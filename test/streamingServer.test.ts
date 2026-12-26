import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
jest.mock('../src/tailwind', () => ({ ...jest.requireActual('../src/tailwind'), compileCss: jest.fn(async () => 'body{}') }));
import express from 'express';
import type { AddressInfo } from 'net';
import { react } from '../src/index';
import type { ReactExtensionOptions } from '../src/index';

const TMP = path.join(__dirname, '.tmp-streaming');
const cwd = process.cwd();
const NAV = { 'X-Kusto-React-Nav': '1' };
const CSP = "default-src 'self';script-src 'self'";
const GOOGLE = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
/** What a visitor reads instead of a part that failed. */
const TEXT = 'This part of the page could not be loaded.';
const SECRET = 'connect ECONNREFUSED db.internal:5432';

const FILES: Record<string, string> = {
    // `now`, and every other prop as a part that waits for it.
    'Show.tsx': `import { Suspense } from 'react'; import { Await, useAsyncError } from 'react-router-dom';
        const Failed = () => <em>{(useAsyncError() as Error).message}</em>;
        export default function Show({ now, ...late }: any) {
            return <main><h1>{now}</h1>{Object.entries(late).map(([name, value]) => (
                <Suspense key={name} fallback={<i>{'wait for ' + name}</i>}>
                    <Await resolve={value as any} errorElement={<Failed />}>{(v: any) => <b>{name + ': ' + v}</b>}</Await>
                </Suspense>))}</main>;
        }`,
    'BadPart.tsx': `import { Suspense } from 'react';
        function Part(): any { throw new Error('part boom'); }
        export default function BadPart({ now }: any) { return <main><h1>{now}</h1><Suspense fallback={<i>wait</i>}><Part /></Suspense></main>; }`,
    'Styled.tsx': `import { Suspense } from 'react';
        export default function Styled({ now }: any) {
            return <main><h1>{now}</h1><Suspense fallback={<i>wait</i>}><link rel="stylesheet" href="/part.css" precedence="default" /><b>part</b></Suspense></main>;
        }`,
    'BadShell.tsx': `export default function BadShell() { throw new Error('shell boom'); }`,
};

function pending<T = string>(): { promise: Promise<T>; arrive(value: T): void; fail(message: string): void } {
    let [arrive, reject]: [(value: T) => void, (error: Error) => void] = [() => undefined, () => undefined];
    const promise = new Promise<T>((resolve, no) => ([arrive, reject] = [resolve, no]));
    return { promise, arrive, fail: (message) => reject(new Error(message)) };
}
const soon = <T>(value: T): Promise<T> => new Promise((resolve) => setTimeout(resolve, 20, value));
const never = new Promise<never>(() => undefined);
const until = async (condition: () => unknown): Promise<void> => {
    for (const start = Date.now(); !(await condition()); ) {
        if (Date.now() - start > 25_000) throw new Error(`not so after 25 s: ${condition}`);
        await soon(0);
    }
};

/** The calls of {@link reported}. `onError` hears of a part when the server is done with the answer. */
const reports = async (count: number): Promise<unknown[][]> => {
    await until(() => reported.mock.calls.length >= count);
    return reported.mock.calls;
};

interface Answer {
    status: number;
    headers: http.IncomingHttpHeaders;
    /** What has arrived so far. */
    body: string;
    /** `body` when the answer is over, whole or not. */
    done: Promise<string>;
    leave(): void;
}

interface Server {
    ext: any;
    log: { Info: jest.Mock; Warn: jest.Mock; Error: jest.Mock };
    /** Resolves when the headers are there. */
    get(url: string, headers?: Record<string, string>, method?: string): Promise<Answer>;
    /** Resolves when everything is there. */
    all(url: string, headers?: Record<string, string>): Promise<Answer>;
    close(): void;
}

/** What `props()` of every page returns in the current test. */
let props: (req: any, res: any) => any;
let handleError: (error: Error, ctx: any) => any;
const reported = jest.fn();
/** Errors of the responses, which would end the process in an app. */
const broken = jest.fn();
const servers: Server[] = [];

const relative = (from: string, to: string): string => path.relative(path.join(cwd, from), path.join(TMP, to));
const OPTIONS: ReactExtensionOptions = {
    pagesDir: relative('src/app', 'views'),
    outDir: relative('', 'out'),
    production: true,
    onError: (error, ctx) => {
        reported((error as Error).message, ctx.phase, ctx.prop, ctx.res.headersSent, ctx.page);
        return handleError(error as Error, ctx);
    },
};

/** A server for the built pages. */
async function start(options: Partial<ReactExtensionOptions> = {}): Promise<Server> {
    const log = { Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() };
    const ext: any = react({ ...OPTIONS, ...options });
    const app = express();
    await ext.onInit({ app, config: {}, registerMiddleware: () => {}, log });
    app.use((req, res, next) => {
        res.on('error', broken);
        if (req.get('x-csp')) res.set('Content-Security-Policy', req.get('x-csp'));
        res.locals.cspNonce = req.get('x-nonce');
        next();
    });
    const route = (at: string, page: string, routeOptions: any = {}): void => {
        const router = express.Router();
        ext.routerMethods.GET_REACT({ router, basePath: at, registerDocumentation: () => {} }, page, { props: (req: any, res: any) => props(req, res), ...routeOptions });
        app.use(at, router);
    };
    route('/stream', 'Show', { ssr: 'stream' });
    route('/whole', 'Show', { ssr: true });
    route('/csr', 'Show', { ssr: false });
    route('/default', 'Show');
    route('/styled', 'Styled', { ssr: 'stream' });
    route('/bad-part', 'BadPart', { ssr: 'stream' });
    route('/bad-shell', 'BadShell', { ssr: 'stream' });
    route('/bad-title', 'Show', { ssr: 'stream', title: () => { throw new Error('title boom'); } });
    route('/bad-document', 'Show', { ssr: 'stream', document: () => { throw new Error('document boom'); } });
    route('/hooks', 'Show', {
        ssr: 'stream',
        title: (p: any) => `${p.now} ${typeof p.reviews.then}`,
        document: ({ props: p }: any) => ({ htmlAttrs: { 'data-late': typeof p.reviews.then }, bodyEnd: [{ tag: 'script', text: 'app()' }] }),
    });
    app.use('/rendered', (req, res, next) => { ext.render(req, res, 'Show', { ssr: 'stream', status: 404, props: props(req, res) }).catch(next); });
    app.use((error: any, _req: any, res: any, next: any) => (res.headersSent ? next(error) : res.status(500).send(`handler: ${error.message}`)));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));

    const get = (url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Answer> =>
        new Promise((resolve, reject) => {
            const { port } = server.address() as AddressInfo;
            const request = http.request({ port, host: '127.0.0.1', path: url, method, headers, agent: false }, (res) => {
                const answer: Answer = { status: res.statusCode!, headers: res.headers, body: '', done: never, leave: () => request.destroy() };
                res.setEncoding('utf8').on('data', (chunk) => (answer.body += chunk));
                answer.done = new Promise((over) => res.on('close', () => over(answer.body)));
                res.on('error', () => undefined); // after leave()
                resolve(answer);
            });
            request.on('error', reject).end();
        });
    const all = async (url: string, headers?: Record<string, string>): Promise<Answer> => {
        const answer = await get(url, headers);
        await answer.done;
        return answer;
    };
    const result: Server = { ext, log, get, all, close: () => { server.closeAllConnections(); server.close(); } };
    servers.push(result);
    return result;
}

/** The answer to a request whose slow value arrives once the rest of the page is there. */
async function streamed(from: Server, url: string, headers?: Record<string, string>): Promise<Answer> {
    const reviews = pending();
    props = () => ({ now: 'fast', reviews: reviews.promise });
    const answer = await from.get(url, headers);
    await until(() => answer.body.includes('type="module"'));
    reviews.arrive('good');
    await answer.done;
    return answer;
}

/** A server that renders with `code` in place of the built bundle, which is './built.cjs' for it. */
async function startWith(name: string, code: string): Promise<Server> {
    const dir = path.join(TMP, name);
    fs.mkdirSync(dir);
    for (const file of fs.readdirSync(path.join(TMP, 'out-server'))) fs.copyFileSync(path.join(TMP, 'out-server', file), path.join(dir, file));
    fs.renameSync(path.join(dir, 'server.cjs'), path.join(dir, 'built.cjs'));
    fs.writeFileSync(path.join(dir, 'server.cjs'), code);
    return start({ serverOutDir: relative('', name) });
}

const boot = (body: string): any => JSON.parse(/<script id="__KUSTO_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(body)![1]);
/** The `nonce` of every script that would run from the page itself. */
const inlineNonces = (body: string): (string | undefined)[] =>
    [...body.matchAll(/<script\b([^>]*)>/g)].filter(([, attrs]) => !/\bsrc=|application\/json/.test(attrs)).map(([, attrs]) => /nonce="([^"]*)"/.exec(attrs)?.[1]);
const expectOrder = (body: string, texts: string[]): void => {
    const found = texts.map((text) => body.indexOf(text));
    expect({ texts, found }).toEqual({ texts, found: [...found].sort((a, b) => a - b) });
    expect(found).not.toContain(-1);
};

let server: Server;
beforeAll(async () => {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.mkdirSync(path.join(TMP, 'views'), { recursive: true });
    for (const [name, content] of Object.entries(FILES)) fs.writeFileSync(path.join(TMP, 'views', name), content);
    const log = { Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() };
    await react(OPTIONS).onBuild!({ rootDir: cwd, appDir: path.join(cwd, 'src/app'), isProduction: true, log } as any);
    server = await start();
});
afterAll(() => {
    servers.forEach((s) => s.close());
    fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => {
    reported.mockReset();
    broken.mockReset();
    handleError = () => undefined;
    for (const { log } of servers) for (const fn of Object.values(log)) fn.mockClear();
});

describe("ssr: 'stream'", () => {
    test('the page starts before the slow value is there, and ends with it', async () => {
        const reviews = pending();
        props = (_req, res) => {
            res.status(404);
            return { now: 'fast', reviews: reviews.promise };
        };
        const answer = await server.get('/stream');
        await until(() => answer.body.includes('type="module"'));
        expect(answer.body).toMatch(/<main><h1>fast<\/h1>.*<i>wait for reviews<\/i>.*<\/main>/);
        expect(answer.body).not.toContain('</html>');
        expect(boot(answer.body)).toMatchObject({ page: 'Show', props: { now: 'fast' }, deferred: { reviews: null }, ssr: true, stream: 10_000 });
        reviews.arrive('good');
        const body = await answer.done;
        expectOrder(body, ['wait for reviews', '__KUSTO_DATA__', 'type="module" async', `data-kusto-late='{"name":"reviews","value":"good"}'`, '<b>reviews: good</b>', '</body>\n</html>']);
        expect(answer.status).toBe(404);
        expect(answer.headers).toMatchObject({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache', 'x-accel-buffering': 'no', vary: 'X-Kusto-React-Nav' });
    });

    test.each([
        ['no promise', () => ({ now: 'fast' })],
        ['a promise that is settled already', () => ({ now: 'fast', reviews: Promise.resolve('good') })],
        ['an async function that has its value in a cache', () => ({ now: 'fast', reviews: (async () => { for (let i = 0; i < 20; i++) await null; return 'good'; })() })],
    ])('with %s, the page is the same as with ssr: true', async (_name, given) => {
        props = given;
        const [streamed, whole] = [await server.all('/stream', { 'x-csp': CSP }), await server.all('/whole', { 'x-csp': CSP })];
        expect(streamed.body).toBe(whole.body);
        expect(streamed.body).not.toContain('wait for');
        expect(streamed.headers).toMatchObject({ etag: whole.headers.etag, 'content-length': whole.headers['content-length'], 'content-security-policy': CSP });
        expect((await server.all('/stream', { 'if-none-match': streamed.headers.etag! })).status).toBe(304);
    });

    test.each([
        ['ssr: true', '/whole', {}],
        ['a crawler', '/stream', { 'user-agent': GOOGLE, 'x-csp': CSP }],
        ['a page that allows no script', '/stream', { 'x-csp': "script-src 'none'" }],
    ])('%s: the page comes whole, with every value in place', async (_name, url, headers: Record<string, string>) => {
        props = () => ({ now: 'fast', reviews: soon('good') });
        const { body, headers: got } = await server.all(url, headers);
        expect(body).toContain('<main><h1>fast</h1><!--$--><b>reviews: good</b><!--/$--></main></div>');
        expect(boot(body)).toMatchObject({ props: { now: 'fast' }, deferred: { reviews: { value: 'good' } }, ssr: true });
        expect(boot(body)).not.toHaveProperty('stream');
        expect(inlineNonces(body)).toEqual([]);
        expect(got.etag).toBeDefined();
        expect(got['content-security-policy']).toBe(headers['x-csp']);
    });

    test('a link and a page without SSR get every value too', async () => {
        props = () => ({ now: 'fast', reviews: soon('good') });
        const { body, headers } = await server.all('/stream', NAV);
        expect(JSON.parse(body)).toMatchObject({ page: 'Show', props: { now: 'fast' }, deferred: { reviews: { value: 'good' } } });
        expect(JSON.parse(body).props).not.toHaveProperty('reviews');
        expect(headers['cache-control']).toBe('private, no-store');
        const csr = (await server.all('/csr')).body;
        expect(csr).toContain('<div id="root"></div>');
        expect(boot(csr)).toMatchObject({ props: { now: 'fast' }, deferred: { reviews: { value: 'good' } }, ssr: false });
    });

    test('pages without a promise carry nothing new', async () => {
        props = () => ({ now: 'fast' });
        expect(JSON.parse((await server.all('/stream', NAV)).body)).not.toHaveProperty('deferred');
        expect(boot((await server.all('/csr')).body)).not.toHaveProperty('deferred');
    });

    test('ext.render() streams too', async () => {
        const reviews = pending();
        props = () => ({ now: 'fast', reviews: reviews.promise });
        const answer = await server.get('/rendered');
        await until(() => answer.body.includes('type="module"'));
        reviews.arrive('good');
        expect(await answer.done).toContain('<b>reviews: good</b>');
        expect(answer.status).toBe(404);
    });

    test('as the default of all pages; a page can still choose', async () => {
        const stream = await start({ ssr: 'stream' });
        expect(boot((await streamed(stream, '/default')).body)).toMatchObject({ ssr: true, stream: 10_000 });
        props = () => ({ now: 'fast', reviews: soon('good') });
        expect(boot((await stream.all('/csr')).body)).toMatchObject({ ssr: false });
        expect(boot((await stream.all('/whole')).body)).not.toHaveProperty('stream');
        expect(boot((await server.all('/default')).body)).toMatchObject({ ssr: false });
    });

    test('title and document get the promises as props() returned them', async () => {
        props = () => ({ now: 'fast', reviews: soon('good') });
        const { body } = await server.all('/hooks');
        expect(body).toContain('<title>fast function</title>');
        expect(body).toMatch(/^<!DOCTYPE html>\n<html [^>]*data-late="function"/);
    });

    test('HEAD does not wait', async () => {
        props = () => ({ now: 'fast', reviews: Promise.reject(new Error(SECRET)), stock: never });
        const answer = await server.get('/stream', { 'x-csp': CSP }, 'HEAD');
        expect(await answer.done).toBe('');
        expect(answer.status).toBe(200);
        expect(answer.headers['content-type']).toBe('text/html; charset=utf-8');
        expect(await reports(1)).toEqual([[SECRET, 'props', 'reviews', true, 'Show']]); // and not the time limit of the other
    });

    test('a server bundle from before this feature renders the page whole', async () => {
        const old = await startWith('old', `exports.renderPage = require('./built.cjs').renderPage;`);
        props = () => ({ now: 'fast', reviews: soon('good') });
        const { body } = await old.all('/stream');
        expect(body).toContain('<b>reviews: good</b>');
        expect(boot(body)).not.toHaveProperty('stream');
    });

    test('the build fails without a server bundle when all pages need it', async () => {
        const esbuild = (_options: any, { side }: { side: string }): void => { if (side === 'server') throw new Error('no server bundle'); };
        const build = (ssr: boolean | 'stream') => react({ ...OPTIONS, outDir: relative('', `broken-${ssr}`), ssr, esbuild }).onBuild!({ rootDir: cwd, appDir: path.join(cwd, 'src/app'), isProduction: true, log: server.log } as any);
        await expect(build(false)).resolves.toBeUndefined();
        await expect(build('stream')).rejects.toThrow('no server bundle');
    });
});

describe('a strict CSP', () => {
    test("React's scripts get a nonce of this response, the scripts of the app do not", async () => {
        const seen = new Set<string>();
        for (let i = 0; i < 2; i++) {
            const { body, headers } = await streamed(server, '/hooks', { 'x-csp': CSP });
            const nonce = /^default-src 'self';script-src 'self' 'nonce-([\w+/=]{22,})'$/.exec(headers['content-security-policy'] as string)![1];
            seen.add(nonce);
            expect(body).toContain('<script>app()</script>');
            const others = inlineNonces(body.replace('<script>app()</script>', ''));
            expect(others.length).toBeGreaterThan(1);
            expect(new Set(others)).toEqual(new Set([nonce]));
        }
        expect(seen.size).toBe(2);
    });

    // React 19.2 shows such a part with a script after its stylesheet has loaded, also in a whole page.
    test('a part with a stylesheet of its own can be shown', async () => {
        props = () => ({ now: 'fast' });
        const { body, headers } = await server.all('/styled', { 'x-csp': CSP });
        expect(boot(body)).not.toHaveProperty('stream');
        expect(body).toContain('<b>part</b>');
        for (const nonce of inlineNonces(body)) expect(headers['content-security-policy']).toContain(`'nonce-${nonce}'`);
    });

    // Whatever version of React is installed here.
    test('a script React puts into a whole page may run', async () => {
        const scripted = await startWith('scripted', `exports.renderPage = require('./built.cjs').renderPage;
            exports.streamPage = (_name, _props, _url, _env, { nonce, onShellReady, onAllReady }) => {
                setImmediate(() => { onShellReady(); onAllReady(); });
                return { abort() {}, pipe(to) { to.write('<b>part</b><script nonce="' + nonce + '">show()</script>'); to.end(); } };
            };`);
        props = () => ({ now: 'fast' });
        const { body, headers } = await scripted.all('/stream', { 'x-csp': CSP });
        expect(boot(body)).not.toHaveProperty('stream');
        expect(headers['content-security-policy']).toBe(`${CSP} 'nonce-${inlineNonces(body)[0]}'`);
    });

    test('an empty nonce of the app is none', async () => {
        const { body, headers } = await streamed(await start({ nonce: () => '' }), '/stream', { 'x-csp': CSP });
        const nonce = /'nonce-([\w+/=]{22,})'$/.exec(headers['content-security-policy'] as string)?.[1];
        expect(new Set(inlineNonces(body))).toEqual(new Set([nonce]));
    });

    test('the nonce of the app is used when there is one', async () => {
        const csp = "script-src 'self' 'nonce-N0'";
        const { body, headers } = await streamed(server, '/stream', { 'x-csp': csp, 'x-nonce': 'N0' });
        expect(new Set(inlineNonces(body))).toEqual(new Set(['N0']));
        expect(headers['content-security-policy']).toBe(csp);
        expect(body).toMatch(/<script type="module" async src="[^"]+" nonce="N0">/);
    });
});

describe('failures', () => {
    test('a value that fails costs only its own part, and the reason stays on the server', async () => {
        const [reviews, stock] = [pending(), pending()];
        props = () => ({ now: 'fast', reviews: reviews.promise, stock: stock.promise });
        const answer = await server.get('/stream');
        await until(() => answer.body.includes('type="module"'));
        reviews.fail(SECRET);
        await until(() => answer.body.includes(`<em>${TEXT}</em>`));
        stock.arrive('3 left');
        const body = await answer.done;
        expect(body).toContain(`data-kusto-late='{"name":"reviews","error":"${TEXT}"}'`);
        expect(body).toContain('<b>stock: 3 left</b>');
        expect(body).not.toContain('ECONNREFUSED');
        expect(await reports(1)).toEqual([[SECRET, 'props', 'reviews', true, 'Show']]);
        expect(server.log.Error.mock.calls).toEqual([[expect.stringContaining('"reviews"'), { error: expect.objectContaining({ message: SECRET }) }]]);
    });

    test.each([
        ['a page sent whole', '/whole', {}],
        ['a page rendered in the browser', '/csr', {}],
        ['a link', '/stream', NAV],
    ])('%s: the same, and the page itself is no error', async (_name, url, headers: Record<string, string>) => {
        handleError = (_error, { res }) => { res.status(500).send('error page'); };
        props = () => ({ now: 'fast', reviews: Promise.reject(new Error(SECRET)), stock: soon('3 left') });
        const { status, body } = await server.all(url, headers);
        expect(status).toBe(200);
        const data = url === '/stream' ? JSON.parse(body) : boot(body);
        expect(data).toMatchObject({ props: { now: 'fast' }, deferred: { reviews: { error: TEXT }, stock: { value: '3 left' } } });
        expect(body).not.toContain('ECONNREFUSED');
        expect(await reports(1)).toEqual([[SECRET, 'props', 'reviews', true, 'Show']]);
    });

    test('whatever onError does, the page goes on, and it hears of every failure', async () => {
        const done: string[] = [];
        handleError = async (error, { res, prop }) => {
            if (prop === 'a') throw error;
            if (prop === 'b') res.status(500).send('error page');
            await soon(0);
            done.push(prop);
        };
        const late = pending();
        props = () => ({ now: 'fast', a: late.promise, b: late.promise, c: late.promise, d: late.promise, e: late.promise, f: late.promise, g: late.promise });
        const answer = await server.get('/stream');
        late.fail(SECRET);
        const body = await answer.done;
        expect(body.match(new RegExp(`<em>${TEXT}</em>`, 'g'))).toHaveLength(7);
        expect(body.endsWith('</body>\n</html>')).toBe(true);
        expect(answer.status).toBe(200);
        await until(() => done.length === 5);
        expect(reported.mock.calls.map(([, , prop]) => prop)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
        // Its own mistake is logged: the answer it wanted to send came too late.
        expect(server.log.Warn.mock.calls).toEqual([[expect.stringContaining('onError'), { error: expect.objectContaining({ code: 'ERR_HTTP_HEADERS_SENT' }) }]]);
    });

    test.each<[string, (res: any) => unknown]>([
        ['a file', (res) => { res.status(500).sendFile(__filename); return true; }],
        ['a text', (res) => { res.status(500).end('error page'); }],
    ])('onError answers with %s: the page it comes too late for arrives whole', async (_name, respond) => {
        handleError = (_error, { res }) => respond(res);
        const [reviews, stock] = [pending(), pending()];
        props = () => ({ now: 'fast', reviews: reviews.promise, stock: stock.promise });
        const answer = await server.get('/stream');
        reviews.fail(SECRET);
        await until(() => answer.body.includes(`<em>${TEXT}</em>`));
        await soon(0); // sendFile() looks for the file first
        stock.arrive('3 left');
        expect(await answer.done).toMatch(/<b>stock: 3 left<\/b>[\s\S]*<\/body>\n<\/html>$/);

        props = () => ({ now: 'fast', reviews: Promise.reject(new Error(SECRET)) });
        for (const [url, headers] of [['/whole', {}], ['/csr', {}], ['/stream', NAV]] as const) {
            const { status, body } = await server.all(url, headers);
            expect({ status, body }).toEqual({ status: 200, body: expect.stringContaining(TEXT) });
        }
        await reports(4);
        await soon(0);
        expect(broken).not.toHaveBeenCalled();
    });

    test('a part that cannot be rendered is left to the browser and reported', async () => {
        props = () => ({ now: 'fast', later: soon('x') });
        const { status, body } = await server.all('/bad-part');
        expect(status).toBe(200);
        expect(body).toMatch(/<h1>fast<\/h1>.*<i>wait<\/i>/s);
        expect(await reports(1)).toEqual([['part boom', 'render', undefined, true, 'BadPart']]);
        expect(server.log.Warn.mock.calls).toEqual([[expect.stringContaining('BadPart'), { error: expect.objectContaining({ message: 'part boom' }) }]]);
    });

    test('a page that cannot be rendered at all is left to the browser, with every value', async () => {
        props = () => ({ now: 'fast', reviews: soon('good') });
        const { status, body } = await server.all('/bad-shell', { 'x-csp': CSP });
        expect(status).toBe(200);
        expect(body).toContain('<div id="root"></div>');
        expect(boot(body)).toMatchObject({ ssr: false, deferred: { reviews: { value: 'good' } } });
        expect(reported.mock.calls).toEqual([['shell boom', 'render', undefined, false, 'BadShell']]);

        handleError = (_error, { res }) => { res.status(500).send('error page'); };
        expect(await server.all('/bad-shell')).toMatchObject({ status: 500, body: 'error page' });
    });

    test.each(['/bad-title', '/bad-document'])('%s: the page is no page, and its values are forgotten', async (url) => {
        const reviews = pending();
        props = () => ({ now: 'fast', reviews: reviews.promise });
        const { status, body } = await server.all(url);
        expect({ status, body }).toEqual({ status: 500, body: expect.stringMatching(/^handler: (title|document) boom$/) });
        reviews.fail(SECRET);
        await soon(0);
        expect(reported.mock.calls.map(([message]) => message)).toEqual([expect.stringMatching(/boom$/)]);
        expect(server.log.Error).not.toHaveBeenCalled();
    });

    // Node ends the process when a promise fails and nobody listens to it.
    test('somebody listens to the promises of a page that is not sent', async () => {
        const then = jest.fn((_resolve, reject) => reject(new Error(SECRET)));
        props = (_req, res) => {
            res.redirect('/login');
            return { reviews: { then } };
        };
        expect((await server.all('/stream')).status).toBe(302);
        expect(then).toHaveBeenCalledTimes(1);
        props = () => ({ reviews: { then } });
        expect((await server.all('/rendered', NAV)).status).toBe(404);
        expect(then).toHaveBeenCalledTimes(2);
        expect(reported).not.toHaveBeenCalled();
    });

    test('a value that takes longer than streamTimeout counts as failed', async () => {
        const hasty = await start({ streamTimeout: 50 });
        props = () => ({ now: 'fast', reviews: never });
        const { body } = await hasty.all('/stream');
        expect(body).toContain(`<em>${TEXT}</em>`);
        expect(JSON.parse((await hasty.all('/stream', NAV)).body).deferred).toEqual({ reviews: { error: TEXT } });
        expect(await reports(2)).toEqual(Array(2).fill([expect.stringContaining('50 ms'), 'props', 'reviews', true, 'Show']));
    });

    test.each([
        ['while props() runs', {}, 'props'],
        ['while a link waits', NAV, 'values'],
        ['while a crawler waits', { 'user-agent': GOOGLE }, 'values'],
        ['while the page is on its way', {}, 'page'],
    ])('a visitor who leaves %s ends the work, and nothing is reported', async (_name, headers: Record<string, string>, moment) => {
        const [reviews, ready] = [pending(), pending()];
        const writeLate = jest.fn();
        let closed = false;
        let leave: (() => void) | undefined;
        props = async (req, res) => {
            res.on('close', () => {
                closed = true;
                res.write = writeLate;
            });
            leave = () => req.socket.destroy();
            if (moment === 'props') await ready.promise;
            return { now: 'fast', reviews: reviews.promise };
        };
        const request = server.get('/stream', headers).catch(() => undefined);
        await until(() => leave);
        if (moment === 'page') await until(async () => (await request)!.body.includes('type="module"'));
        else await soon(0);
        leave!();
        await until(() => closed);
        ready.arrive('');
        await soon(0);
        reviews.fail(SECRET);
        await soon(0);
        expect(writeLate).not.toHaveBeenCalled();
        expect(reported).not.toHaveBeenCalled();
        expect(server.log.Error).not.toHaveBeenCalled();
        expect(server.log.Warn).not.toHaveBeenCalled();
    });

    test('a part that failed before the visitor left is reported', async () => {
        const reviews = pending();
        props = () => ({ now: 'fast', reviews: reviews.promise, stock: never });
        const answer = await server.get('/stream');
        reviews.fail(SECRET);
        await until(() => answer.body.includes(`<em>${TEXT}</em>`));
        answer.leave();
        expect(await reports(1)).toEqual([[SECRET, 'props', 'reviews', true, 'Show']]);
    });
});
