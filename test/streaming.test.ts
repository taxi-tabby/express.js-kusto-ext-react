import * as http from 'http';
import * as zlib from 'zlib';
import type { AddressInfo } from 'net';
import * as React from 'react';
import { renderToPipeableStream } from 'react-dom/server';
import { Await } from 'react-router-dom';
import { Deferred } from '../src/deferred';
import { LATE_END } from '../src/shell';
import { PageRender, isCrawler, sendInPieces } from '../src/streaming';

const h = React.createElement as (type: any, props?: any, ...children: any[]) => React.ReactElement;

/** A promise that settles when the test says so. */
function pending<T>(): { promise: Promise<T>; arrive(value: T): void } {
    let arrive!: (value: T) => void;
    const promise = new Promise<T>((resolve) => (arrive = resolve));
    return { promise, arrive };
}

async function until(condition: () => boolean): Promise<void> {
    for (const start = Date.now(); !condition(); ) {
        if (Date.now() - start > 25_000) throw new Error(`not so after 25 s: ${condition}`);
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

/** Longer than a test takes, however slow the computer is. */
const LONG = 60_000;

function render(element: React.ReactElement, timeout = LONG): PageRender {
    return new PageRender((options) => renderToPipeableStream(element, options as any), { nonce: 'n1', timeout });
}

/** A part that shows `wait` until the promise is there. */
const part = (promise: Promise<unknown>, show: (value: any) => unknown = (value) => h('b', null, value)): React.ReactElement =>
    h(React.Suspense, { fallback: 'wait' }, h(Await, { resolve: promise, children: show }));

const Broken = (): never => {
    throw new Error('boom');
};

describe('PageRender', () => {
    test('a page that waits for nothing is complete together with its shell', async () => {
        const page = render(h('main', null, h(React.Suspense, { fallback: 'wait' }, h('p', null, 'hi'))));
        await page.shell;
        expect(page.complete).toBe(true);
        expect(page.markup()).toBe('<main><!--$--><p>hi</p><!--/$--></main>');
    });

    test('finished parts stay in place however big they are, so no script has to move them', async () => {
        const big = (name: string) => h(React.Suspense, { key: name, fallback: 'wait' }, h('p', null, name + 'x'.repeat(50_000)));
        const page = render(h('main', null, big('one'), big('two'), h('footer', null, 'end')));
        await page.shell;
        expect(page.complete).toBe(true);
        const html = page.markup();
        expect(html).toMatch(/<p>onex+<\/p>.*<p>twox+<\/p>.*<footer>end<\/footer><\/main>$/);
        expect(html).not.toMatch(/<script|hidden|wait/);
    });

    test('a page that waits has its shell first, and everything later', async () => {
        const rows = pending<string>();
        const page = render(h('main', null, part(rows.promise)));
        await page.shell;
        expect(page.complete).toBe(false);
        rows.arrive('rows');
        await page.all;
        expect(page.complete).toBe(true);
        expect(page.markup()).toBe('<main><!--$--><b>rows</b><!--/$--></main>');
    });

    test('a shell that cannot be rendered is no failed part', async () => {
        const failed = jest.fn();
        const page = render(h('main', null, h(Broken)));
        page.onFailure(failed);
        await expect(page.shell).rejects.toThrow('boom');
        expect(failed).not.toHaveBeenCalled();
    });

    test('a part that fails is reported once, also to somebody who asks later', async () => {
        const early = jest.fn();
        const page = render(h('main', null, h(React.Suspense, { fallback: 'wait' }, h(Broken))));
        page.onFailure(early);
        await page.shell;
        const late = jest.fn();
        page.onFailure(late);
        for (const listener of [early, late]) {
            expect(listener.mock.calls).toEqual([[expect.objectContaining({ message: 'boom' })]]);
        }
        expect(page.markup()).toContain('wait'); // the browser renders that part
    });

    test('a deferred value that failed is not reported a second time', async () => {
        const failed = jest.fn();
        const deferred = Deferred.from({ rows: Promise.reject(new Error('secret')) }, LONG)!;
        const page = render(h('main', null, part(deferred.promises().rows)));
        page.onFailure(failed);
        await page.shell;
        await page.all;
        expect(failed).not.toHaveBeenCalled();
    });

    test('a part that never comes is given up after the timeout', async () => {
        const failed = jest.fn();
        const page = render(h('main', null, part(new Promise(() => undefined)), part(new Promise(() => undefined))), 20);
        page.onFailure(failed);
        await page.shell;
        await page.all;
        expect(page.markup()).toContain('wait');
        expect(failed.mock.calls).toEqual([[expect.objectContaining({ message: expect.stringContaining('streamTimeout') })]]);
    });

    test('so is a shell that never comes', async () => {
        const page = render(h(Await, { resolve: new Promise(() => undefined), children: () => null }), 20);
        await expect(page.shell).rejects.toThrow('streamTimeout');
        await page.all;
    });

    test('without a limit nothing is given up', async () => {
        const rows = pending<string>();
        const page = render(part(rows.promise), Infinity);
        await page.shell;
        await new Promise((resolve) => setTimeout(resolve, 50)); // `setTimeout(…, Infinity)` fires at once
        rows.arrive('rows');
        await page.all;
        expect(page.markup()).toContain('<b>rows</b>');
    });

    test('stop() ends a render nobody waits for, without a report', async () => {
        const failed = jest.fn();
        const page = render(h('main', null, part(new Promise(() => undefined))));
        page.onFailure(failed);
        await page.shell;
        page.stop();
        await page.all;
        const early = render(h(Await, { resolve: new Promise(() => undefined), children: () => null }));
        early.onFailure(failed);
        early.stop();
        await expect(early.shell).rejects.toThrow();
        await early.all;
        expect(failed).not.toHaveBeenCalled();
    });
});

/* ------------------------------------------------------------------------------------------ */

const HTML = { start: '[start]', rest: '[rest]', end: '[end]' };

interface Reading {
    /** What has arrived so far. */
    body: string;
    /** The whole body. */
    done: Promise<string>;
}

/** One request to a real server. */
async function exchange(answer: (res: any) => unknown, read?: (res: http.IncomingMessage) => NodeJS.ReadableStream): Promise<Reading> {
    const server = http.createServer((_req, res) => void answer(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const reading: Reading = { body: '', done: Promise.resolve('') };
    reading.done = new Promise((resolve, reject) => {
        http.get({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', agent: false }, (res) => {
            const stream = read ? read(res) : res;
            stream.on('data', (chunk) => (reading.body += chunk));
            stream.on('end', () => server.close(() => resolve(reading.body)));
            stream.on('error', reject);
        }).on('error', reject);
    });
    return reading;
}

/** The texts appear in this order. */
function expectOrder(body: string, texts: string[]): void {
    const found = texts.map((text) => body.indexOf(text));
    expect({ texts, found }).toEqual({ texts, found: [...found].sort((a, b) => a - b) });
    expect(found).not.toContain(-1);
}

describe('sendInPieces', () => {
    test('the shell goes out at once, the late data before the markup made of it', async () => {
        const rows = pending<string>();
        const deferred = Deferred.from({ rows: rows.promise }, LONG)!;
        const page = render(h('main', null, part(deferred.promises().rows)));
        await page.shell;
        const answer = await exchange((res) => sendInPieces(res, page, HTML, deferred));
        await until(() => answer.body.includes('[rest]'));
        expect(answer.body).toMatch(/^\[start\]<main>.*wait.*<\/main>.*\[rest\]$/s);
        rows.arrive('late rows');
        const body = await answer.done;
        expectOrder(body, ['[start]', 'wait', '[rest]', 'data-kusto-late=', '<b>late rows</b>', '[end]']);
        expect(body.endsWith('[end]')).toBe(true);
    });

    test('a value the page does not show is sent as well, and the page ends after it', async () => {
        const unused = pending<string>();
        const deferred = Deferred.from({ unused: unused.promise }, LONG)!;
        const page = render(h('main', null, 'hi'));
        await page.shell;
        const answer = await exchange((res) => sendInPieces(res, page, HTML, deferred));
        await until(() => answer.body.includes('[rest]'));
        expect(answer.body).not.toContain('[end]');
        unused.arrive('for later');
        const body = await answer.done;
        expectOrder(body, ['[start]', '<main>hi</main>', '[rest]', 'for later', '[end]']);
        expect(body.endsWith('[end]')).toBe(true);
    });

    test('every value goes out once, also those that arrive while the page is put together', async () => {
        const [early, one, two] = [pending<string>(), pending<string>(), pending<string>()];
        const deferred = Deferred.from({ early: early.promise, one: one.promise, two: two.promise }, LONG)!;
        const page = render(h('main', null, 'hi'));
        await page.shell;
        early.arrive('in the page');
        await until(() => !!deferred.results().early);
        const html = { ...HTML, deferred: deferred.results() };
        one.arrive('1');
        two.arrive('2');
        await deferred.all();
        const body = await (await exchange((res) => sendInPieces(res, page, html, deferred))).done;
        expect(body).toBe(`[start]<main>hi</main>[rest]<template data-kusto-late='{"name":"one","value":"1"}'></template><template data-kusto-late='{"name":"two","value":"2"}'></template>${LATE_END}[end]`);
    });

    test('tells the browser that nothing is missing, but not when React gave up', async () => {
        const page = render(h('main', null, 'hi'));
        await page.shell;
        expect(await (await exchange((res) => sendInPieces(res, page, HTML, null))).done).toBe(`[start]<main>hi</main>[rest]${LATE_END}[end]`);
        const half = new PageRender(
            ({ onShellReady }) => {
                setTimeout(() => onShellReady?.());
                return {
                    pipe(to) {
                        to.write('<main>');
                        setTimeout(() => to.destroy(new Error('broken')), 10);
                    },
                    abort: () => undefined,
                };
            },
            { nonce: 'n1', timeout: LONG },
        );
        await half.shell;
        expect(await (await exchange((res) => sendInPieces(res, half, HTML, null))).done).toBe('[start]<main>[rest][end]');
        half.stop();
    });

    test('a reader that stalls gets the same page as a fast one', async () => {
        const rows = Array.from({ length: 30_000 }, (_, i) => `row ${i}`);
        const list = (items: string[]) => h('ul', null, items.map((row) => h('li', { key: row }, row)));
        const read = async (stall: boolean): Promise<string> => {
            const late = pending<string[]>();
            const deferred = Deferred.from({ rows: late.promise }, LONG)!;
            const page = render(h('main', null, list(rows), part(deferred.promises().rows, list)));
            await page.shell;
            const answer = await exchange(
                (res) => {
                    setImmediate(late.arrive, rows);
                    return sendInPieces(res, page, HTML, deferred);
                },
                (res) => {
                    if (stall) {
                        res.pause();
                        setTimeout(() => res.resume(), 300);
                    }
                    return res;
                },
            );
            return answer.done;
        };
        const [fast, slow] = await Promise.all([read(false), read(true)]);
        expect(fast.length).toBeGreaterThan(1_000_000);
        expect(slow === fast).toBe(true); // no diff of megabytes
        expectOrder(slow, ['[start]', '<li>row 0</li>', '<li>row 29999</li>', '[rest]', 'data-kusto-late=', '[end]']);
    });

    test('a middleware that compresses sends each piece at once', async () => {
        /** What the `compression` middleware does to a response. */
        const compress = (res: any): void => {
            const [write, end, on] = [res.write.bind(res), res.end.bind(res), res.on.bind(res)];
            const gzip = zlib.createGzip();
            gzip.on('data', (chunk) => write(chunk));
            gzip.on('end', () => end());
            res.write = (chunk: any) => gzip.write(chunk);
            res.end = (chunk: any) => gzip.end(chunk);
            res.on = (event: string, listener: any) => (event === 'drain' ? (gzip.on(event, listener), res) : on(event, listener));
            res.flush = () => gzip.flush();
        };
        const [unused, rows, other] = [pending<string>(), pending<string>(), pending<string>()];
        const deferred = Deferred.from({ unused: unused.promise, rows: rows.promise, other: other.promise }, LONG)!;
        const page = render(h('main', null, part(deferred.promises().rows)));
        await page.shell;
        const answer = await exchange(
            (res) => {
                compress(res);
                return sendInPieces(res, page, HTML, deferred);
            },
            (res) => res.pipe(zlib.createGunzip()),
        );
        await until(() => answer.body.includes('[rest]'));
        unused.arrive('not shown'); // React has nothing to send for it
        await until(() => answer.body.includes('not shown'));
        rows.arrive('late rows');
        await until(() => answer.body.includes('<b>late rows</b>'));
        other.arrive('for later');
        expect(await answer.done).toMatch(/for later.*\[end\]$/s);
    });

    test('when the visitor leaves, it is over, and nothing is written any more', async () => {
        const failed = jest.fn();
        const rows = pending<string>();
        const deferred = Deferred.from({ rows: rows.promise }, LONG)!;
        const page = render(h('main', null, part(deferred.promises().rows)));
        page.onFailure(failed);
        await page.shell;
        let sent!: Promise<void>;
        let write!: jest.SpyInstance;
        const server = http.createServer((_req, res) => {
            res.once('close', () => page.stop()); // as the extension does
            write = jest.spyOn(res, 'write');
            sent = sendInPieces(res, page, HTML, deferred);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        await new Promise<void>((resolve) => {
            const req = http.get({ port: (server.address() as AddressInfo).port, host: '127.0.0.1', agent: false }, (res) => {
                res.on('error', () => undefined);
                res.once('data', () => {
                    req.destroy();
                    resolve();
                });
            });
        });
        await sent;
        await page.all;
        write.mockClear();
        rows.arrive('late rows');
        await deferred.all();
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(write).not.toHaveBeenCalled();
        expect(failed).not.toHaveBeenCalled();
        await new Promise((resolve) => server.close(resolve));
    });
});

describe('isCrawler', () => {
    const request = (agent?: string) => ({ get: (name: string) => (name.toLowerCase() === 'user-agent' ? agent : undefined) });

    test.each([
        'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
        'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
        'Mozilla/5.0 (compatible; Yahoo! Slurp; http://help.yahoo.com/help/us/ysearch/slurp)',
        'Mozilla/5.0 (compatible; Yeti/1.1; +https://naver.me/spd)',
        'Mozilla/5.0 (compatible; Daum/4.1; +http://cs.daum.net/faq/15/4118.html?faqId=28966)',
        'facebookexternalhit/1.1; kakaotalk-scrap/1.0; +https://devtalk.kakao.com/t/scrap/33984',
        'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
        'WhatsApp/2.23.20.0',
        'Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5',
        'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
        'Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)',
    ])('gets the whole page at once: %s', (agent) => {
        expect(isCrawler(request(agent))).toBe(true);
    });

    test.each([
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1',
        'Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36',
        'Mozilla/5.0 (Linux; Android 14; SM-S911N) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36;KAKAOTALK 2410520',
        'Mozilla/5.0 (Linux; Android 14; SM-S911N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36 DaumApps/8.5.0 DaumDevice/mobile',
        undefined,
    ])('is a visitor: %s', (agent) => {
        expect(isCrawler(request(agent))).toBe(false);
    });
});
