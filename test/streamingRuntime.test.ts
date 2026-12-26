/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import { PassThrough } from 'stream';
import * as router from 'react-router-dom';
import * as client from '../src/client';
import { boot } from '../src/runtime';
import { receiveLate } from '../src/late';
import { LATE_END, renderLateData } from '../src/shell';
import { settledPromise } from '../src/settled';
import { INLINE_FLAG, LATE_ERROR } from '../src/constants';
import type { BootData, DeferredResult } from '../src/constants';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as any).setImmediate ??= (fn: () => void) => setTimeout(fn, 0); // React's server uses it
const act: (fn: () => unknown) => Promise<void> = (React as any).act;
const h = React.createElement;
const { reload, setUrl } = client;

/* -------------------------------- the document ------------------------------- */

let readyState: DocumentReadyState;
Object.defineProperty(document, 'readyState', { configurable: true, get: () => readyState });
/** The parser has reached the end, or the visitor pressed Stop. A dead connection has no event at all. */
const endDocument = (): void => {
    readyState = 'interactive';
    document.dispatchEvent(new Event('readystatechange'));
};
const find = (selector: string) => document.querySelector(selector);
const text = (selector: string) => find(selector)?.textContent;

beforeEach(() => {
    readyState = 'loading';
    document.body.innerHTML = '';
});

describe('receiveLate', () => {
    const add = (html: string): void => document.body.insertAdjacentHTML('beforeend', html);
    const arrive = (name: string, result: DeferredResult): void => add(renderLateData(name, result));
    const flush = async (): Promise<void> => {
        for (let i = 0; i < 20; i++) await null;
    };
    let late: ReturnType<typeof receiveLate>;
    /** What came out of the promises the page got first. */
    let seen: Record<string, unknown>;
    let broken: jest.Mock;
    function receive(deferred: Record<string, DeferredResult | null>, ...[timeout = 10_000]: [timeout?: number | null]) {
        late = receiveLate(deferred, timeout);
        const promises = late.promises();
        seen = {};
        for (const [name, promise] of Object.entries(promises)) {
            promise.then(
                (value) => (seen[name] = value),
                (error) => (seen[name] = `error: ${error.message}`),
            );
        }
        late.onBroken((broken = jest.fn()));
        return promises;
    }

    beforeEach(() => jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] }));
    afterEach(() => {
        late.stop();
        jest.useRealTimers();
    });

    it('takes each value out of the document when it arrives', async () => {
        receive({ total: { value: 3 }, rows: null, user: null, none: null });
        await flush();
        expect(seen).toEqual({ total: 3 });
        arrive('rows', { value: [1, 2] });
        await flush();
        expect(seen).toEqual({ total: 3, rows: [1, 2] });
        arrive('user', { error: 'no user' });
        arrive('none', {});
        await flush();
        expect(seen).toEqual({ total: 3, rows: [1, 2], user: 'error: no user', none: undefined });
        expect(find('template')).toBeNull();
    });

    it('a value that came before the page asks can be read at once', () => {
        arrive('rows', { value: 1 });
        const promises = receive({ rows: null, total: { value: 3 } });
        expect(promises.rows).toHaveProperty('status', 'fulfilled');
        expect(promises.total).toHaveProperty('status', 'fulfilled');
    });

    it('believes only what the server put directly into <body>', async () => {
        document.body.innerHTML = `<div id="root">${renderLateData('rows', { value: 'fake' })}${LATE_END}</div>`;
        receive({ rows: null });
        add(`<div hidden id="S:0">${renderLateData('rows', { value: 'fake' })}</div>`);
        await flush();
        expect(seen).toEqual({});
        expect(document.querySelectorAll('template')).toHaveLength(3); // part of the page
        endDocument();
        expect(broken).toHaveBeenCalledTimes(1);
    });

    it('is done when the server says so', async () => {
        receive({ rows: null });
        arrive('rows', { value: 1 });
        add(LATE_END);
        await flush();
        expect([seen, find('template'), jest.getTimerCount()]).toEqual([{ rows: 1 }, null, 0]);
        endDocument();
        expect(broken).not.toHaveBeenCalled();
    });

    it('also when everything comes with the last piece', async () => {
        receive({ rows: null });
        arrive('rows', { value: 1 });
        add(LATE_END);
        endDocument(); // before the page has heard of the new elements
        await flush();
        expect([seen, broken.mock.calls]).toEqual([{ rows: 1 }, []]);
    });

    it('a document that breaks off gives the page errors for what is missing', async () => {
        const { rows } = receive({ rows: null, total: null });
        arrive('total', { value: 3 });
        endDocument();
        await flush();
        expect(seen).toEqual({ total: 3, rows: `error: ${LATE_ERROR}` });
        expect(broken).toHaveBeenCalledTimes(1);
        const [renewed] = broken.mock.calls[0];
        expect(renewed).toEqual({ rows: expect.anything(), total: expect.objectContaining({ status: 'fulfilled', value: 3 }) });
        expect(renewed.rows).toHaveProperty('status', 'rejected');
        expect(renewed.rows).not.toBe(rows); // React 18 looks at a part again only when it gets something new
        expect(jest.getTimerCount()).toBe(0);
    });

    it('also when only the markup is missing', async () => {
        const { rows } = receive({ rows: null });
        arrive('rows', { value: 1 });
        endDocument();
        expect(broken).toHaveBeenCalledTimes(1);
        const [renewed] = broken.mock.calls[0];
        expect(renewed.rows).toMatchObject({ status: 'fulfilled', value: 1 });
        expect(renewed.rows).not.toBe(rows);
    });

    it('also when that was before the page asks', () => {
        endDocument();
        const { rows } = receive({ rows: null });
        expect(rows).toHaveProperty('status', 'rejected');
        expect(broken).toHaveBeenCalledTimes(1);
        expect(broken.mock.calls[0][0].rows).not.toBe(rows);
    });

    it('also when a value cannot be read', async () => {
        receive({ rows: null });
        add('<template data-kusto-late="{"></template>');
        add(LATE_END);
        await flush();
        expect(seen).toEqual({ rows: `error: ${LATE_ERROR}` });
        expect(broken).toHaveBeenCalledTimes(1);
    });

    it('gives up on a dead connection, of which the browser says nothing', async () => {
        receive({ rows: null, total: null });
        jest.advanceTimersByTime(14_000);
        arrive('total', { value: 3 }); // a sign of life: the time starts again
        await flush();
        jest.advanceTimersByTime(14_000);
        await flush();
        expect([seen, broken.mock.calls]).toEqual([{ total: 3 }, []]);
        jest.advanceTimersByTime(2_000);
        await flush();
        expect(seen).toEqual({ total: 3, rows: `error: ${LATE_ERROR}` });
        expect(broken).toHaveBeenCalledTimes(1);
    });

    it('a slow connection is not a dead one: what comes after all replaces the error', async () => {
        receive({ rows: null, total: null });
        jest.advanceTimersByTime(20_000);
        expect(broken).toHaveBeenCalledTimes(1);
        arrive('rows', { value: 'late' });
        await flush();
        expect(broken).toHaveBeenCalledTimes(2);
        expect(broken.mock.calls[1][0].rows).toMatchObject({ status: 'fulfilled', value: 'late' });
        expect(broken.mock.calls[1][0].total).toHaveProperty('status', 'rejected');
        endDocument();
        expect(broken).toHaveBeenCalledTimes(2);
    });

    it.each([null, 2 ** 31 - 1, 2 ** 40])('without a limit (%s) it waits for the end of the document', (timeout) => {
        receive({ rows: null }, timeout);
        jest.advanceTimersByTime(24 * 60 * 60_000);
        expect(broken).not.toHaveBeenCalled();
        endDocument();
        expect(broken).toHaveBeenCalledTimes(1);
    });

    it('waits for nothing on a page that came whole', async () => {
        late = receiveLate({ rows: { value: 1 } }, undefined);
        late.onBroken((broken = jest.fn()));
        expect(late.promises().rows).toHaveProperty('status', 'fulfilled');
        expect(jest.getTimerCount()).toBe(0);
        endDocument();
        expect(broken).not.toHaveBeenCalled();
    });

    it('stops', async () => {
        receive({ rows: null });
        late.stop();
        arrive('rows', { value: 1 });
        endDocument();
        await flush();
        expect([seen, broken.mock.calls, jest.getTimerCount()]).toEqual([{}, [], 0]);
    });
});

/* ------------------------------------ pages ----------------------------------- */

/** How often the browser itself has shown a fallback. */
let fallbacks: number;
let go: (to: string) => void;

/** The pages, made with one copy of React. */
function createPages(React: typeof import('react'), router: typeof import('react-router-dom'), { useLeaveGuard }: typeof import('../src/client')) {
    const { Await, Link } = router;
    function Loading() {
        React.useEffect(() => {
            fallbacks++;
        }, []);
        return h('p', { id: 'loading' }, 'Loading');
    }
    function Failed() {
        return h('p', { id: 'failed' }, (router.useAsyncError() as Error).message);
    }
    function Counter({ id }: { id: string }) {
        const [n, setN] = React.useState(0);
        return h('button', { id, onClick: () => setN(n + 1) }, `${id} ${n}`);
    }
    function Product({ name, reviews }: { name: string; reviews: Promise<string> }) {
        const [draft, setDraft] = React.useState('');
        useLeaveGuard(draft !== '');
        const navigate = router.useNavigate();
        React.useEffect(() => {
            go = navigate;
        });
        return h(
            'div',
            null,
            h('h1', null, name + draft),
            h(Counter, { id: 'buy' }),
            h('button', { id: 'draft', onClick: () => setDraft('*') }),
            h(Link, { id: 'tab', to: '/product/tab' }),
            h(Link, { id: 'other', to: '/other' }),
            h(
                React.Suspense,
                { fallback: h(Loading) },
                h(Await, {
                    resolve: reviews,
                    errorElement: h(Failed),
                    children: (words) => h('section', null, h('b', { id: 'reviews' }, words as string), h(Counter, { id: 'like' })),
                }),
            ),
        );
    }
    function Other() {
        return h('div', null, h('h1', null, 'Other'), h(Link, { id: 'product', to: '/product' }));
    }
    return { Product, Other } as Record<string, React.ComponentType<any>>;
}

/** What the bundles hold. The server has a React of its own: in one copy its render would show through in the browser's. */
let pages: Record<'browser' | 'server', Record<string, React.ComponentType<any>>>;
let server: { router: any; render: typeof import('react-dom/server').renderToPipeableStream; createPages(): Record<string, React.ComponentType<any>> };
jest.isolateModules(() => {
    const router = require('react-router-dom');
    server = {
        router: router.StaticRouter ? router : require('react-router-dom/server'),
        render: require('react-dom/server.node').renderToPipeableStream,
        createPages: createPages.bind(null, require('react'), router, require('../src/client')),
    };
});

/* ----------------------------------- harness ---------------------------------- */

const STREAMED: Partial<BootData> = { deferred: { reviews: null }, stream: 10_000 };
const payload = (page: string, props: object = {}, extra: object = {}) => ({ __kusto: 1, build: 'B', page, props, title: page, ...extra });
let routes: Record<string, unknown>;
let adapter: { assign: jest.Mock; replace: jest.Mock; reload: jest.Mock };
let dispose: () => void;
let errors: string[];
let warnings: string[];
let scrollTo: jest.Mock;

function pending(): { promise: Promise<string>; arrive(value: string): void; fail(error: Error): void } {
    let [arrive, fail]: [(value: string) => void, (error: Error) => void] = [() => undefined, () => undefined];
    const promise = new Promise<string>((resolve, reject) => ([arrive, fail] = [resolve, reject]));
    return { promise, arrive, fail };
}

/** The page as React's own server sends it: what can be shown at once, and what follows. */
async function fromServer(reviews: Promise<unknown>): Promise<{ shell: string; rest: Promise<string> }> {
    const out = new PassThrough();
    let html = '';
    out.on('data', (chunk) => (html += chunk));
    const ended = new Promise((resolve) => out.on('end', resolve));
    await new Promise<void>((resolve, reject) => {
        const stream = server.render(h(server.router.StaticRouter, { location: '/product' }, h(pages.server.Product, { name: 'Lamp', reviews })), {
            onShellReady: () => {
                stream.pipe(out);
                resolve();
            },
            onShellError: reject,
            onError: () => undefined,
        });
    });
    const shell = html;
    return { shell, rest: ended.then(() => html.slice(shell.length)) };
}

const parse = (html: string): DocumentFragment => {
    const holder = document.createElement('template');
    holder.innerHTML = html;
    return holder.content;
};
/** The next piece of the document arrives. Its scripts run, unless `blocked`. */
const piece = (html: DocumentFragment, blocked = false) =>
    act(async () => {
        for (const node of Array.from(html.childNodes)) {
            if (node.nodeName !== 'SCRIPT') {
                document.body.append(node);
            } else if (!blocked) {
                const script = document.createElement('script');
                script.textContent = node.textContent;
                document.body.append(script);
            }
        }
    });

const loaders = { Product: async () => ({ default: pages.browser.Product }), Other: async () => ({ default: pages.browser.Other }) };
const show = (html: string): void => {
    window.history.pushState(null, '', '/product');
    document.body.innerHTML = `<div id="root">${html}</div>`;
};
async function start(over: Partial<BootData> = {}): Promise<void> {
    const navigation = { prefetch: false, prefetchTtl: 0, anchors: false };
    const data: BootData = { page: 'Product', props: { name: 'Lamp' }, ssr: true, build: 'B', navigation, routes: ['/product', '/other'], ...over };
    await act(async () => {
        dispose = await boot({ loaders, data, adapter });
    });
}

const wait = (ms = 0) => act(() => new Promise((resolve) => setTimeout(resolve, ms)));
const until = async (condition: () => unknown): Promise<void> => {
    for (const begin = Date.now(); !(await condition()); await wait(5)) {
        if (Date.now() - begin > 25_000) throw new Error(`not so after 25 s: ${condition}\n${document.body.innerHTML}`);
    }
};
const click = async (selector: string): Promise<void> => {
    await act(async () => {
        find(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
    });
    await wait();
};
const back = async (steps = 1): Promise<void> => {
    await act(async () => {
        const popped = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true }));
        window.history.go(-steps);
        await popped;
    });
    await wait(20);
};
const path = () => window.location.pathname + window.location.search + window.location.hash;
/** React 19 says so of a part that was missing when the document broke off. */
const withoutBreak = (list: string[]) => list.filter((e) => !/server could not finish this Suspense boundary/.test(e));
/** Errors nobody caught, as a page's monitoring would see them. */
const uncaught = (e: ErrorEvent): void => {
    e.preventDefault();
    errors.push(String(e.error));
};

describe('pages', () => {
    beforeEach(() => {
        fallbacks = 0;
        pages = { browser: createPages(React, router, client), server: server.createPages() };
        errors = [];
        warnings = [];
        (window as any)[INLINE_FLAG] = 1;
        window.sessionStorage.clear();
        window.scrollTo = scrollTo = jest.fn() as any;
        adapter = { assign: jest.fn(), replace: jest.fn(), reload: jest.fn() };
        routes = {
            '/product': payload('Product', { name: 'Chair' }, { deferred: { reviews: { value: 'fine' } } }),
            '/other': payload('Other'),
        };
        window.addEventListener('error', uncaught);
        jest.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args.map(String).join(' ')));
        jest.spyOn(console, 'warn').mockImplementation((...args) => void warnings.push(args.map(String).join(' ')));
        (globalThis as any).fetch = jest.fn(async (url: string) => {
            const body = routes[url.slice(window.location.origin.length)];
            return { status: body ? 200 : 404, redirected: false, headers: { get: () => (body ? 'application/json' : 'text/html') }, json: async () => body };
        });
    });
    afterEach(async () => {
        await act(async () => dispose());
        window.removeEventListener('error', uncaught);
        jest.restoreAllMocks();
        delete (window as any)[INLINE_FLAG];
        expect([errors, warnings]).toEqual([[], []]);
    });

    describe('a page that is still arriving', () => {
        it('works at once, and takes over its slow part when that comes', async () => {
            const reviews = pending();
            const page = await fromServer(reviews.promise);
            show(page.shell);
            const heading = find('h1');
            await start(STREAMED);
            await click('#buy');
            expect([text('#buy'), text('#loading')]).toEqual(['buy 1', 'Loading']);
            reviews.arrive('good');
            const rest = parse(renderLateData('reviews', { value: 'good' }) + (await page.rest) + LATE_END);
            const part = rest.querySelector('#reviews');
            await piece(rest);
            await act(async () => endDocument());
            await until(() => !find('#loading'));
            await until(async () => text('#like') === 'like 1' || (await click('#like')));
            expect(text('#reviews')).toBe('good');
            expect(find('#reviews')).toBe(part); // the server's markup, not made again
            expect(find('h1')).toBe(heading);
            expect(fallbacks).toBe(0);
        });

        it('shows its slow part also when the page has changed in the meantime', async () => {
            const reviews = pending();
            const page = await fromServer(reviews.promise);
            show(page.shell);
            await start(STREAMED);
            await click('#draft'); // the component around <Suspense>: React then drops the server's part
            expect([text('h1'), text('#loading')]).toEqual(['Lamp*', 'Loading']);
            reviews.arrive('good');
            await piece(parse(renderLateData('reviews', { value: 'good' }) + (await page.rest) + LATE_END));
            await until(() => text('#reviews') === 'good');
            expect(find('#loading')).toBeNull();
        });

        it('shows the errorElement of a part that failed', async () => {
            const reviews = pending();
            const page = await fromServer(reviews.promise);
            show(page.shell);
            await start(STREAMED);
            reviews.fail(new Error(LATE_ERROR));
            await piece(parse(renderLateData('reviews', { error: LATE_ERROR }) + (await page.rest) + LATE_END));
            await until(() => !find('#loading'));
            await wait(20);
            expect([text('#failed'), fallbacks]).toEqual([LATE_ERROR, 0]);
        });

        it.each(['after the page has started', 'before the page starts'])('that breaks off %s shows errors, not fallbacks', async (when) => {
            const page = await fromServer(pending().promise);
            show(page.shell);
            if (when.startsWith('before')) endDocument();
            await start(STREAMED);
            if (when.startsWith('after')) await act(async () => endDocument());
            await until(() => text('#failed') === LATE_ERROR);
            expect(find('#loading')).toBeNull();
            errors = withoutBreak(errors);
        });

        it('that breaks off does not scroll again to a #fragment', async () => {
            const scrolled = ((Element.prototype as any).scrollIntoView = jest.fn());
            const page = await fromServer(pending().promise);
            show(page.shell);
            await start(STREAMED);
            await act(async () => go('#buy'));
            await act(async () => endDocument());
            await until(() => text('#failed') === LATE_ERROR);
            expect(scrolled).toHaveBeenCalledTimes(1);
            delete (Element.prototype as any).scrollIntoView;
            errors = withoutBreak(errors);
        });

        it('still reports what differs from the markup of the server', async () => {
            const page = await fromServer(pending().promise);
            show(page.shell.replace('Lamp', 'Lump'));
            await start(STREAMED);
            await until(() => text('h1') === 'Lamp');
            expect(errors).toContainEqual(expect.stringMatching(/^Error: (Hydration failed|There was an error while hydrating|Text content does not match)/));
            errors = [];
        });

        it('is left alone once the app is taken down', async () => {
            const page = await fromServer(pending().promise);
            show(page.shell);
            await start(STREAMED);
            await act(async () => dispose());
            await piece(parse(renderLateData('reviews', { value: 'good' })));
            expect(document.querySelectorAll('body > template')).toHaveLength(1);
        });

        it('that breaks off inside a slow part shows it from its value', async () => {
            const page = await fromServer(pending().promise);
            show(page.shell);
            await start(STREAMED);
            await piece(parse(renderLateData('reviews', { value: 'good' }) + '<div hidden id="S:0"><section><b>go</b></section></div>'));
            await act(async () => endDocument());
            await until(() => text('#reviews') === 'good');
            expect([find('#loading'), fallbacks]).toEqual([null, 0]);
            errors = withoutBreak(errors);
        });

        it('that breaks off is finished by the browser also where no prop is waited for', async () => {
            const code = pending();
            const Lazy = React.lazy(() => code.promise.then((words) => ({ default: () => h('p', { id: 'lazy' }, words) })));
            pages.browser.Product = pages.server.Product = () => h('main', null, h(React.Suspense, { fallback: h('p', { id: 'loading' }, 'Loading') }, h(Lazy)));
            const page = await fromServer(pending().promise);
            show(page.shell);
            await start({ stream: 10_000 });
            await act(async () => code.arrive('code'));
            await wait(20);
            expect([text('#loading'), text('#lazy')]).toEqual(['Loading', undefined]); // the server's part would come now
            await act(async () => endDocument());
            await until(() => text('#lazy') === 'code');
            errors = withoutBreak(errors);
        });

        it('is rendered in the browser when its inline scripts are blocked', async () => {
            const reviews = pending();
            const page = await fromServer(reviews.promise);
            show(page.shell);
            delete (window as any)[INLINE_FLAG];
            await start(STREAMED);
            expect([text('h1'), text('#loading')]).toEqual(['Lamp', 'Loading']);
            reviews.arrive('good');
            await piece(parse(renderLateData('reviews', { value: 'good' }) + (await page.rest) + LATE_END), true);
            await until(() => text('#root #reviews') === 'good');
            expect(find('#root #loading')).toBeNull();
            expect(warnings).toEqual([expect.stringContaining('Content-Security-Policy')]);
            warnings = [];
        });

        it('can be left; what still comes changes nothing', async () => {
            const reviews = pending();
            const page = await fromServer(reviews.promise);
            show(page.shell);
            await start({ deferred: { reviews: null, total: null }, stream: 10_000 });
            await click('#other');
            expect([text('h1'), path()]).toEqual(['Other', '/other']);
            reviews.arrive('good');
            await piece(parse(renderLateData('reviews', { value: 'good' }) + (await page.rest)));
            await act(async () => endDocument());
            expect([text('h1'), find('#reviews')]).toEqual(['Other', null]);
            expect(document.querySelectorAll('body > template')).toHaveLength(0);
            await back();
            expect([text('h1'), text('#reviews')]).toEqual(['Chair', 'fine']);
        });

        it('keeps what reload() brought when the old document breaks off', async () => {
            const page = await fromServer(pending().promise);
            show(page.shell);
            await start(STREAMED);
            await act(() => reload());
            expect([text('h1'), text('#reviews')]).toEqual(['Chair', 'fine']);
            await act(async () => endDocument());
            await wait(20);
            expect([text('#reviews'), text('#failed')]).toEqual(['fine', undefined]);
        });
    });

    it('a page that came whole needs no fallback', async () => {
        const page = await fromServer(settledPromise({ value: 'good' }));
        show(page.shell);
        const part = find('#reviews');
        await start({ deferred: { reviews: { value: 'good' } } });
        await click('#like');
        expect([text('#reviews'), text('#like'), fallbacks]).toEqual(['good', 'like 1', 0]);
        expect(find('#reviews')).toBe(part);
    });

    describe('in the history', () => {
        beforeEach(async () => {
            show('');
            await start({ ssr: false, deferred: { reviews: { value: 'good' } } });
        });
        const view = () => [path(), text('h1'), text('#reviews')];
        const stored = () => window.history.state.kusto;
        /** The browser refuses an entry with a promise in its state. */
        const canMove = async (): Promise<void> => {
            await act(async () => setUrl('?moved'));
            expect([path(), stored(), errors]).toEqual([`${window.location.pathname}?moved`, undefined, []]);
        };

        it('a link shows the page without its fallback, and its values stay in memory', async () => {
            expect([view(), stored()]).toEqual([['/product', 'Lamp', 'good'], undefined]);
            await click('#other');
            expect(stored()).toMatchObject({ page: 'Other' });
            await click('#product');
            expect([view(), stored(), fallbacks]).toEqual([['/product', 'Chair', 'fine'], undefined, 0]);
        });

        it('Back onto a route only the page knows brings back what it showed', async () => {
            await click('#tab');
            expect([view(), stored()]).toEqual([['/product/tab', 'Lamp', 'good'], undefined]);
            await click('#other');
            await back();
            expect([view(), fallbacks]).toEqual([['/product/tab', 'Lamp', 'good'], 0]);
            await click('#other');
            await back();
            expect([view(), adapter.reload.mock.calls.length]).toEqual([['/product/tab', 'Lamp', 'good'], 0]);
            await canMove();
        });

        it('Back onto such a route after a reload asks the server for a document', async () => {
            await click('#tab');
            await click('#other');
            await act(async () => dispose()); // the next document knows nothing of this one's memory
            await start({ page: 'Other', props: {}, ssr: false });
            await back();
            expect(adapter.reload).toHaveBeenCalledTimes(1);
        });

        it('Back onto a page the server no longer has shows it as it was', async () => {
            await click('#other');
            delete routes['/product'];
            await back();
            expect([view(), adapter.reload.mock.calls.length]).toEqual([['/product', 'Lamp', 'good'], 0]);
        });

        it('no more pages stay in memory than browsers keep entries', async () => {
            for (let i = 0; i < 50; i++) await act(async () => setUrl(`?n=${i}`));
            await click('#other');
            delete routes['/product'];
            await back(50);
            expect([view(), adapter.reload.mock.calls.length]).toEqual([['/product?n=0', 'Lamp', 'good'], 0]);
            await click('#other');
            await back(2);
            expect(adapter.reload).toHaveBeenCalledTimes(1);
        });

        it('the page can change its URL, and a #fragment can', async () => {
            await act(async () => setUrl('?tab=2'));
            await act(async () => setUrl('?tab=3', { replace: true }));
            await act(async () => go('?tab=3#part'));
            expect([view(), stored()]).toEqual([['/product?tab=3#part', 'Lamp', 'good'], undefined]);
            await back(2);
            expect([view(), fallbacks]).toEqual([['/product', 'Lamp', 'good'], 0]);
            await canMove();
        });

        it('reload() brings new values, without a fallback', async () => {
            await act(() => reload());
            expect([view(), stored(), fallbacks]).toEqual([['/product', 'Chair', 'fine'], undefined, 0]);
            await canMove();
        });

        it('a guarded page can take back its URL', async () => {
            window.confirm = jest.fn(() => false);
            await click('#other');
            window.history.pushState(null, '', '/other?raw'); // the app's own entry, of unknown distance
            await click('#product');
            await click('#draft');
            await back(2);
            await until(() => path() === '/product');
            expect([text('h1'), stored()]).toEqual(['Chair*', undefined]);
        });
    });

    describe('the scroll position after a reload', () => {
        let grow: Set<() => void>;
        beforeEach(async () => {
            grow = new Set();
            (globalThis as any).ResizeObserver = class {
                constructor(private callback: () => void) {}
                observe() {
                    grow.add(this.callback);
                }
                disconnect() {
                    grow.delete(this.callback);
                }
            };
            (performance as any).getEntriesByType = () => [{ type: 'reload' }];
            const page = await fromServer(pending().promise);
            show(page.shell);
            window.history.replaceState({ key: 'k' }, '');
            window.sessionStorage.setItem('kusto-react:scroll', JSON.stringify({ k: [0, 900] }));
        });
        afterEach(() => {
            delete (globalThis as any).ResizeObserver;
            delete (performance as any).getEntriesByType;
        });
        const grows = (): unknown[] => {
            scrollTo.mockClear();
            grow.forEach((callback) => callback());
            return scrollTo.mock.calls;
        };

        it('is reached once the page is long enough', async () => {
            await start(STREAMED);
            expect(scrollTo.mock.calls).toEqual([[0, 900]]);
            expect(grows()).toEqual([[0, 900]]);
            expect(grows()).toEqual([[0, 900]]);
            await act(async () => endDocument());
            await until(() => grow.size === 0);
            errors = withoutBreak(errors);
        });

        it.each(['wheel', 'touchmove', 'keydown', 'mousedown'])('is given up when the visitor takes over (%s)', async (type) => {
            await start(STREAMED);
            window.dispatchEvent(new Event(type));
            expect(grows()).toEqual([]);
        });

        it('does not follow to the next page', async () => {
            await start(STREAMED);
            await act(async () => go('/other'));
            await until(() => text('h1') === 'Other');
            expect(grows()).toEqual([]);
        });

        it('is set once when the page is complete', async () => {
            endDocument();
            await start({ deferred: { reviews: { value: 'good' } }, ssr: false });
            expect(scrollTo.mock.calls).toEqual([[0, 900]]);
            expect(grow.size).toBe(0);
        });
    });
});
