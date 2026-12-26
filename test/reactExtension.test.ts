import * as fs from 'fs';
import * as path from 'path';
// Tailwind 4.3.4+ cannot load inside Jest's sandbox: run the real compileCss out of process.
jest.mock('../src/tailwind', () => ({
    ...jest.requireActual('../src/tailwind'),
    compileCss: (o: any) => jest.requireActual('./helpers/tailwindProcess').compileCssOutOfProcess(o),
}));
import { react } from '../src/reactExtension';
import * as serverBundleModule from '../src/serverBundle';
import * as bundlerModule from '../src/bundler';

const noopLog = { Info: () => {}, Warn: () => {}, Error: () => {}, Debug: () => {} };
const tick = () => new Promise((r) => setTimeout(r, 20));

/** Parse the boot data block out of a rendered shell. */
function bootData(html: string): any {
    const m = html.match(/<script id="__KUSTO_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) throw new Error('no boot data block');
    return JSON.parse(m[1]);
}

/** Invoke GET_REACT and return the HTML the handler sends. */
async function renderRoute(ext: any, component: string, routeOptions?: any, req: any = {}): Promise<string> {
    const getMock = jest.fn();
    const ctx: any = { router: { get: getMock }, basePath: '', registerDocumentation: jest.fn() };
    ext.routerMethods.GET_REACT(ctx, component, routeOptions);
    const handler = getMock.mock.calls[0][1];
    const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
    handler(req, res, (e: any) => { throw e; });
    await tick();
    return res.send.mock.calls[0][0] as string;
}

describe('react() extension', () => {
    it('returns a structurally valid KustoExtension', () => {
        const ext = react();
        expect(ext.name).toBe('@expressjs-kusto/react');
        expect(typeof ext.version).toBe('string');
        expect(typeof ext.routerMethods?.GET_REACT).toBe('function');
        expect(typeof ext.onInit).toBe('function');
        expect(typeof ext.onBuild).toBe('function');
    });

    it('GET_REACT registers a GET route and OpenAPI doc, and the handler serves the page shell', async () => {
        const ext = react();
        const getMock = jest.fn();
        const docMock = jest.fn();
        const ctx: any = { router: { get: getMock }, basePath: '', registerDocumentation: docMock };

        ext.routerMethods!.GET_REACT(ctx, 'Home', { props: { name: 'kusto' }, title: 'Home Title' });

        expect(getMock).toHaveBeenCalledTimes(1);
        const [routePath, handler] = getMock.mock.calls[0];
        expect(routePath).toBe('/');
        expect(docMock).toHaveBeenCalledWith('GET', '/', expect.objectContaining({ summary: expect.any(String) }));

        const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
        handler({}, res, (e: any) => { throw e; });
        await tick();

        expect(res.status).toHaveBeenCalledWith(200);
        const html = res.send.mock.calls[0][0] as string;
        expect(bootData(html).page).toBe('Home');
        expect(html).toContain('"name":"kusto"');
        expect(html).toContain('<title>Home Title</title>');
    });

    it('a page without promises asks no more of a response than before (an app may test with a mock)', async () => {
        const getMock = jest.fn();
        const ctx: any = { router: { get: getMock }, basePath: '', registerDocumentation: jest.fn() };
        react({ onError: jest.fn() }).routerMethods!.GET_REACT(ctx, 'Home', { ssr: 'stream' });
        const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
        const next = jest.fn();
        getMock.mock.calls[0][1]({}, res, next);
        await tick();
        expect([res.send.mock.calls.length, next.mock.calls]).toEqual([1, []]);
    });

    it('GET_REACT answers a client-side navigation request with the page payload as JSON', async () => {
        const ext = react({ production: true, ssr: true });
        const getMock = jest.fn();
        const ctx: any = { router: { get: getMock }, basePath: '', registerDocumentation: jest.fn() };
        ext.routerMethods!.GET_REACT(ctx, 'admin/Dashboard', {
            title: 'Dash',
            props: (req: any) => ({ id: req.params.id }),
        });
        const handler = getMock.mock.calls[0][1];
        const res: any = {
            status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn(), json: jest.fn(),
            vary: jest.fn(), set: jest.fn(),
        };
        const req: any = { params: { id: '7' }, get: (h: string) => (h === 'X-Kusto-React-Nav' ? '1' : undefined) };
        handler(req, res, (e: any) => { throw e; });
        await tick();
        expect(res.send).not.toHaveBeenCalled();
        expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({ __kusto: 1, page: 'admin/Dashboard', props: { id: '7' }, title: 'Dash' }),
        );
        expect(res.vary).toHaveBeenCalledWith('X-Kusto-React-Nav');
        expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
        expect(res.set).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    });

    it('GET_REACT still serves the HTML shell (with Vary) for a normal document request', async () => {
        const ext = react({ production: true });
        const getMock = jest.fn();
        const ctx: any = { router: { get: getMock }, basePath: '', registerDocumentation: jest.fn() };
        ext.routerMethods!.GET_REACT(ctx, 'Home');
        const handler = getMock.mock.calls[0][1];
        const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn(), json: jest.fn(), vary: jest.fn() };
        handler({ get: () => undefined }, res, (e: any) => { throw e; });
        await tick();
        expect(res.json).not.toHaveBeenCalled();
        expect(bootData(res.send.mock.calls[0][0]).page).toBe('Home');
        expect(res.vary).toHaveBeenCalledWith('X-Kusto-React-Nav');
    });

    it('sends the URL patterns of all pages although the core sets basePath only after GET_REACT ran', async () => {
        const ext = react({ production: true });
        // Core loading order: every route module runs (basePath still ''), then each router gets its path.
        const register = (component: string) => {
            const ctx: any = { router: { get: jest.fn() }, basePath: '', registerDocumentation: jest.fn() };
            ext.routerMethods!.GET_REACT(ctx, component);
            return ctx;
        };
        const home = register('Home');
        const about = register('About');
        const room = register('Room');
        home.basePath = ''; // the core strips the trailing slash of '/'
        about.basePath = '/about';
        room.basePath = '/rooms/:id';

        const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn() };
        about.router.get.mock.calls[0][1]({}, res, (e: any) => { throw e; });
        await tick();
        expect(bootData(res.send.mock.calls[0][0]).routes).toEqual(['/', '/about', '/rooms/:id']);
    });

    it('GET_REACT throws on a missing/invalid component name', () => {
        const ext = react();
        const ctx: any = { router: { get: jest.fn() }, registerDocumentation: jest.fn() };
        expect(() => ext.routerMethods!.GET_REACT(ctx, '' as any)).toThrow(/page component name/);
    });

    it('onInit mounts static serving for the built assets', async () => {
        const ext = react({ production: true, mountPath: '/assets' }); // production: skip dev rebuild
        const useMock = jest.fn();
        const ctx: any = { app: { use: useMock }, config: {}, registerMiddleware: () => {}, log: noopLog };
        await ext.onInit!(ctx);
        expect(useMock).toHaveBeenCalledTimes(1);
        expect(useMock.mock.calls[0][0]).toBe('/assets');
        expect(typeof useMock.mock.calls[0][1]).toBe('function'); // express.static middleware
    });

    it('onBuild warns and no-ops when there is no default pages directory, but fails for a configured one', async () => {
        const warn = jest.fn();
        const ctx: any = { rootDir: process.cwd(), appDir: process.cwd(), isProduction: true, log: { ...noopLog, Warn: warn } };
        await react().onBuild!(ctx);
        expect(warn).toHaveBeenCalled();
        await expect(react({ pagesDir: 'does/not/exist' }).onBuild!(ctx)).rejects.toThrow(/does\/not\/exist/);
    });
});

describe('react() SSR', () => {
    it('default (no ssr option) renders the CSR shell — unchanged behavior', async () => {
        const ext = react({ production: true });
        const html = await renderRoute(ext, 'Home', { props: { name: 'kusto' } });
        expect(bootData(html).ssr).toBe(false);
        expect(html).toContain('<div id="root"></div>');
    });

    it('falls back to CSR when ssr is enabled but no server bundle is loaded', async () => {
        // production: true skips the dev build, so the server renderer is never loaded.
        const ext = react({ ssr: true, production: true });
        const html = await renderRoute(ext, 'Home', { props: { name: 'kusto' } }, { originalUrl: '/' });
        expect(bootData(html).ssr).toBe(false);
        expect(html).toContain('<div id="root"></div>');
    });

    describe('with a built + loaded server bundle (integration)', () => {
        // pagesDir resolves to test/fixtures/pages: resolve(cwd, 'src/app', '../../test/fixtures/pages').
        const PAGES_REL = '../../test/fixtures/pages';
        const OUT_REL = 'test/.tmp-ext-ssr';
        const clientDir = path.resolve(process.cwd(), OUT_REL + '-dev');
        const serverDir = path.resolve(process.cwd(), 'test', '.tmp-ext-ssr-server-dev');
        const warnSpy = jest.fn();
        let ext: any;

        beforeAll(async () => {
            ext = react({ ssr: true, tailwind: false, watch: false, pagesDir: PAGES_REL, outDir: OUT_REL });
            const initCtx: any = {
                app: { use: jest.fn() },
                config: {},
                registerMiddleware: () => {},
                log: { ...noopLog, Warn: warnSpy },
            };
            await ext.onInit(initCtx);
        });

        afterAll(() => {
            fs.rmSync(clientDir, { recursive: true, force: true });
            fs.rmSync(serverDir, { recursive: true, force: true });
        });

        beforeEach(() => warnSpy.mockClear());

        it('server-renders the page into #root and flags hydration', async () => {
            const html = await renderRoute(ext, 'Home', { props: { name: 'kusto' } }, { originalUrl: '/' });
            expect(bootData(html).ssr).toBe(true);
            expect(html).toContain('Hello');
            expect(html).toContain('kusto');
            // The client bundle still loads for hydration (content-hashed module entry).
            expect(html).toMatch(/<script type="module" src="\/__kusto_react\/client-[A-Z0-9]{8}\.js"><\/script>/);
        });

        it('per-route ssr:false overrides the global ssr:true (CSR for that route)', async () => {
            const html = await renderRoute(ext, 'Home', { ssr: false, props: { name: 'kusto' } }, { originalUrl: '/' });
            expect(bootData(html).ssr).toBe(false);
            expect(html).toContain('<div id="root"></div>');
        });

        it('falls back to CSR with a warning when the SSR render throws', async () => {
            // 'Nope' is not in the registry, so renderPage throws → caught → CSR fallback.
            const html = await renderRoute(ext, 'Nope', { props: {} }, { originalUrl: '/' });
            expect(bootData(html).ssr).toBe(false);
            expect(html).toContain('<div id="root"></div>');
            expect(warnSpy).toHaveBeenCalled();
        });
    });
});

describe('react() SSR — lazy server-bundle loading (backward compat)', () => {
    const cwd = process.cwd();
    const OUT_REL = 'test/.tmp-ext-lazy';
    const clientDir = path.resolve(cwd, OUT_REL);
    const serverDir = path.resolve(cwd, 'test', '.tmp-ext-lazy-server');
    const serverFile = path.join(serverDir, 'server.cjs');
    const warnSpy = jest.fn();
    let ext: any;
    let initWarnCount = -1;

    beforeAll(async () => {
        fs.mkdirSync(serverDir, { recursive: true });
        // A server bundle that throws when require()'d — loading it MUST warn + fall back to CSR.
        fs.writeFileSync(serverFile, 'throw new Error("boom at require time");\n');
        ext = react({ ssr: false, production: true, tailwind: false, outDir: OUT_REL });
        await ext.onInit({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: { ...noopLog, Warn: warnSpy } });
        initWarnCount = warnSpy.mock.calls.length;
    });

    afterAll(() => {
        fs.rmSync(serverDir, { recursive: true, force: true });
        fs.rmSync(clientDir, { recursive: true, force: true });
    });

    beforeEach(() => warnSpy.mockClear());

    it('does not require the server bundle at onInit (CSR-only projects never run page code in Node)', () => {
        expect(initWarnCount).toBe(0);
    });

    it('a CSR route never triggers a server-bundle load', async () => {
        const html = await renderRoute(ext, 'Home', { props: {} }, { originalUrl: '/' });
        expect(bootData(html).ssr).toBe(false);
        expect(warnSpy).not.toHaveBeenCalled();
    });

    it('a per-route ssr:true request loads the bundle and falls back to CSR with a warning when require throws', async () => {
        const html = await renderRoute(ext, 'Home', { ssr: true, props: {} }, { originalUrl: '/' });
        expect(bootData(html).ssr).toBe(false);
        expect(warnSpy).toHaveBeenCalled();
    });
});

describe('react() SSR — diagnostics & production wiring', () => {
    const cwd = process.cwd();

    it('warns at onInit when ssr is enabled globally but no server bundle exists', async () => {
        const warn = jest.fn();
        const OUT = 'test/.tmp-ext-missing';
        const ext = react({ ssr: true, production: true, tailwind: false, outDir: OUT });
        await ext.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: { ...noopLog, Warn: warn } } as any);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('no server bundle'));
        fs.rmSync(path.resolve(cwd, OUT), { recursive: true, force: true });
        fs.rmSync(path.resolve(cwd, 'test', '.tmp-ext-missing-server'), { recursive: true, force: true });
    });

    it('falls back to CSR with a warning when the server bundle lacks a renderPage export', async () => {
        const warn = jest.fn();
        const OUT = 'test/.tmp-ext-noexport';
        const serverDir = path.resolve(cwd, 'test', '.tmp-ext-noexport-server');
        fs.mkdirSync(serverDir, { recursive: true });
        fs.writeFileSync(path.join(serverDir, 'server.cjs'), 'module.exports = {};\n');
        const ext = react({ ssr: true, production: true, tailwind: false, outDir: OUT });
        await ext.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: { ...noopLog, Warn: warn } } as any);
        warn.mockClear();
        const html = await renderRoute(ext, 'Home', { ssr: true, props: {} }, { originalUrl: '/' });
        expect(bootData(html).ssr).toBe(false);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('did not export renderPage'));
        fs.rmSync(path.resolve(cwd, OUT), { recursive: true, force: true });
        fs.rmSync(serverDir, { recursive: true, force: true });
    });

    it('onInit resolves and logs an error (does not crash) when the server bundle build fails', async () => {
        // A failed (re)build must not leave a stale bundle to be served: the failure is logged at
        // Error level and the untrustworthy output is removed, rather than silently degrading.
        const spy = jest.spyOn(serverBundleModule, 'buildServerBundle').mockRejectedValue(new Error('boom'));
        const error = jest.fn();
        const OUT = 'test/.tmp-ext-buildfail';
        const ext = react({ ssr: true, tailwind: false, watch: false, pagesDir: '../../test/fixtures/pages', outDir: OUT });
        await expect(
            ext.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: { ...noopLog, Error: error } } as any),
        ).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith(expect.stringContaining('server bundle build failed'), expect.anything());
        spy.mockRestore();
        fs.rmSync(path.resolve(cwd, OUT + '-dev'), { recursive: true, force: true });
        fs.rmSync(path.resolve(cwd, 'test', '.tmp-ext-buildfail-server-dev'), { recursive: true, force: true });
    });

    it('removes a stale server bundle when the (re)build fails, so old code is never served', async () => {
        const spy = jest.spyOn(serverBundleModule, 'buildServerBundle').mockRejectedValue(new Error('boom'));
        const OUT = 'test/.tmp-ext-stale';
        const serverDir = path.resolve(cwd, 'test', '.tmp-ext-stale-server-dev');
        const serverFile = path.join(serverDir, 'server.cjs');
        fs.mkdirSync(serverDir, { recursive: true });
        // A stale bundle on disk from a previous successful build.
        fs.writeFileSync(serverFile, 'module.exports = { renderPage: () => "STALE" };\n');
        const ext = react({ ssr: true, tailwind: false, watch: false, pagesDir: '../../test/fixtures/pages', outDir: OUT });
        await ext.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: noopLog } as any);
        // The failed rebuild must have deleted the untrustworthy stale bundle.
        expect(fs.existsSync(serverFile)).toBe(false);
        spy.mockRestore();
        fs.rmSync(path.resolve(cwd, OUT + '-dev'), { recursive: true, force: true });
        fs.rmSync(serverDir, { recursive: true, force: true });
    });

    it('onInit removes the stale client manifest and logs an error when the client build fails', async () => {
        // The client build is what originally hard-failed on a co-located helper; its failure must
        // also drop the stale bundle and log loudly (symmetric with the server path).
        const spy = jest.spyOn(bundlerModule, 'buildClientBundle').mockRejectedValue(new Error('boom'));
        const error = jest.fn();
        const OUT = 'test/.tmp-ext-clientfail';
        const clientDir = path.resolve(cwd, OUT + '-dev');
        // The manifest is what points pages at the client build: a failed build must remove it.
        const manifestFile = path.resolve(cwd, 'test', '.tmp-ext-clientfail-server-dev', 'manifest.json');
        fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
        fs.writeFileSync(manifestFile, JSON.stringify({ version: 1, build: 'STALE', entry: 'client-STALE000.js', entryImports: [], css: [], pages: {} }));
        const ext = react({ tailwind: false, watch: false, pagesDir: '../../test/fixtures/pages', outDir: OUT });
        await expect(
            ext.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: { ...noopLog, Error: error } } as any),
        ).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith(expect.stringContaining('client bundle build failed'), expect.anything());
        expect(fs.existsSync(manifestFile)).toBe(false);
        spy.mockRestore();
        fs.rmSync(clientDir, { recursive: true, force: true });
        fs.rmSync(path.resolve(cwd, 'test', '.tmp-ext-clientfail-server-dev'), { recursive: true, force: true });
    });

    it('onBuild writes the server bundle to the sibling dir, and a fresh production instance loads + renders it from disk', async () => {
        const OUT_REL = 'test/.tmp-ext-prod';
        const clientDir = path.resolve(cwd, OUT_REL);
        const serverDir = path.resolve(cwd, 'test', '.tmp-ext-prod-server');
        const serverFile = path.join(serverDir, 'server.cjs');
        try {
            // 1) Build via onBuild (uses appDir for pages, rootDir for output paths).
            const buildExt = react({ ssr: true, tailwind: false, pagesDir: 'fixtures/pages', outDir: OUT_REL });
            await buildExt.onBuild!({ rootDir: cwd, appDir: path.resolve(cwd, 'test'), isProduction: true, log: noopLog } as any);
            expect(fs.existsSync(serverFile)).toBe(true);
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            expect(typeof require(serverFile).renderPage).toBe('function');

            // 2) A fresh production instance must NOT build, then load-from-disk on the first SSR request.
            const runExt = react({ ssr: true, production: true, tailwind: false, pagesDir: '../../test/fixtures/pages', outDir: OUT_REL });
            await runExt.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: noopLog } as any);
            const html = await renderRoute(runExt, 'Home', { props: { name: 'kusto' } }, { originalUrl: '/' });
            expect(bootData(html).ssr).toBe(true);
            expect(html).toContain('Hello');
            expect(html).toContain('kusto');
        } finally {
            fs.rmSync(clientDir, { recursive: true, force: true });
            fs.rmSync(serverDir, { recursive: true, force: true });
        }
    });
});

describe('react() assets: manifest, caching, CSP', () => {
    const cwd = process.cwd();
    const OUT = 'test/.tmp-ext-assets';
    const clientDir = path.resolve(cwd, OUT);
    const serverDir = path.resolve(cwd, 'test', '.tmp-ext-assets-server');
    const manifest = {
        version: 1,
        build: 'BUILD123',
        entry: 'client-AAAAAAAA.js',
        entryImports: ['chunks/chunk-BBBBBBBB.js'],
        css: ['styles-CCCCCCCC.css'],
        pages: { Home: { js: ['chunks/Home-DDDDDDDD.js', 'chunks/chunk-BBBBBBBB.js'], css: ['chunks/Home-EEEEEEEE.css'] } },
    };

    beforeAll(() => {
        fs.mkdirSync(serverDir, { recursive: true });
        fs.writeFileSync(path.join(serverDir, 'manifest.json'), JSON.stringify(manifest));
    });
    afterAll(() => {
        fs.rmSync(clientDir, { recursive: true, force: true });
        fs.rmSync(serverDir, { recursive: true, force: true });
    });

    const prodExt = (extra: any = {}) => react({ production: true, outDir: OUT, mountPath: '/r', ...extra });

    it('links the hashed entry, stylesheets (global + page) and modulepreloads (deduped) from the manifest', async () => {
        const html = await renderRoute(prodExt(), 'Home');
        expect(html).toContain('<script type="module" src="/r/client-AAAAAAAA.js"></script>');
        expect(html).toContain('<link rel="stylesheet" href="/r/styles-CCCCCCCC.css" />');
        expect(html).toContain('<link rel="stylesheet" href="/r/chunks/Home-EEEEEEEE.css" data-kusto-page-css />');
        expect(bootData(html).css).toEqual(['/r/chunks/Home-EEEEEEEE.css']);
        expect(bootData(html).routes).toEqual(['/']);
        expect(html).toContain('<link rel="modulepreload" href="/r/chunks/Home-DDDDDDDD.js" />');
        expect(html.match(/chunk-BBBBBBBB\.js/g)).toHaveLength(1);
        expect(bootData(html).build).toBe('BUILD123');
    });

    it('a page with no chunk entry still gets the entry and global CSS', async () => {
        const html = await renderRoute(prodExt(), 'Other');
        expect(html).toContain('/r/client-AAAAAAAA.js');
        expect(html).toContain('/r/styles-CCCCCCCC.css');
        expect(html).not.toContain('Home-DDDDDDDD');
    });

    it('the navigation payload carries the build id and the page CSS', async () => {
        const ext = prodExt();
        const getMock = jest.fn();
        ext.routerMethods!.GET_REACT({ router: { get: getMock }, basePath: '', registerDocumentation: jest.fn() } as any, 'Home');
        const res: any = { status: jest.fn(() => res), json: jest.fn(), set: jest.fn(), vary: jest.fn() };
        getMock.mock.calls[0][1]({ get: () => '1' }, res, (e: any) => { throw e; });
        await tick();
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ build: 'BUILD123', css: ['/r/chunks/Home-EEEEEEEE.css'] }));
    });

    it('uses res.locals.cspNonce by default, and a custom nonce() when given', async () => {
        const ext = prodExt();
        const getMock = jest.fn();
        ext.routerMethods!.GET_REACT({ router: { get: getMock }, basePath: '', registerDocumentation: jest.fn() } as any, 'Home');
        const res: any = { status: jest.fn(() => res), type: jest.fn(() => res), send: jest.fn(), set: jest.fn(), locals: { cspNonce: 'abc' } };
        getMock.mock.calls[0][1]({ get: () => undefined }, res, (e: any) => { throw e; });
        await tick();
        expect(res.send.mock.calls[0][0]).toContain('src="/r/client-AAAAAAAA.js" nonce="abc"');
        expect(res.set).toHaveBeenCalledWith('Cache-Control', 'private, no-cache');

        const custom = await renderRoute(prodExt({ nonce: () => 'xyz' }), 'Home');
        expect(custom).toContain('nonce="xyz"');
    });

    it('serves hashed assets as immutable for a year and anything else as no-cache', async () => {
        const useMock = jest.fn();
        await prodExt().onInit!({ app: { use: useMock }, config: {}, registerMiddleware: () => {}, log: noopLog } as any);
        const [mount, staticMw] = useMock.mock.calls[useMock.mock.calls.length - 1];
        expect(mount).toBe('/r');
        // Exercise the static handler through a real HTTP request.
        fs.mkdirSync(clientDir, { recursive: true });
        fs.writeFileSync(path.join(clientDir, 'client-AAAAAAAA.js'), 'x');
        fs.writeFileSync(path.join(clientDir, 'notes.txt'), 'x');
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const app = require('express')();
        app.use(mount, staticMw);
        const server = await new Promise<any>((resolve) => { const srv = app.listen(0, () => resolve(srv)); });
        const base = `http://127.0.0.1:${server.address().port}`;
        const headersFor = async (url: string) => {
            const r = await fetch(base + url);
            await r.text();
            return { 'cache-control': r.headers.get('cache-control'), 'x-content-type-options': r.headers.get('x-content-type-options') };
        };
        try {
        expect((await headersFor('/r/client-AAAAAAAA.js'))['cache-control']).toBe('public, max-age=31536000, immutable');
        const plain = await headersFor('/r/notes.txt');
        expect(plain['cache-control']).toBe('no-cache');
        expect(plain['x-content-type-options']).toBe('nosniff');
        } finally {
            server.close();
        }
    });

    it('logs one error and still serves a script-less shell when no build exists', async () => {
        const error = jest.fn();
        const ext = react({ production: true, outDir: 'test/.tmp-ext-nobuild' });
        await ext.onInit!({ app: { use: jest.fn() }, config: {}, registerMiddleware: () => {}, log: { ...noopLog, Error: error } } as any);
        const html = await renderRoute(ext, 'Home');
        await renderRoute(ext, 'Home');
        expect(error).toHaveBeenCalledTimes(1);
        expect(error.mock.calls[0][0]).toContain('no client build found');
        expect(html).not.toContain('type="module"');
        expect(bootData(html).page).toBe('Home');
        fs.rmSync(path.resolve(cwd, 'test/.tmp-ext-nobuild'), { recursive: true, force: true });
    });
});

describe('react() onBuild: hashed assets + manifest', () => {
    const cwd = process.cwd();
    const OUT_REL = 'test/.tmp-ext-build';
    const clientDir = path.resolve(cwd, OUT_REL);
    const serverDir = path.resolve(cwd, 'test', '.tmp-ext-build-server');
    afterAll(() => {
        fs.rmSync(clientDir, { recursive: true, force: true });
        fs.rmSync(serverDir, { recursive: true, force: true });
    });

    it('writes hashed client files + Tailwind CSS, a private manifest, and removes stale outputs', async () => {
        fs.mkdirSync(path.join(clientDir, 'chunks'), { recursive: true });
        fs.writeFileSync(path.join(clientDir, 'client.js'), '/* not a hashed name: never deleted */');
        fs.mkdirSync(path.join(clientDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(clientDir, 'assets', 'logo.png'), 'user asset');
        fs.writeFileSync(path.join(clientDir, 'client-OLDOLD00.js'), '/* stale */');
        fs.writeFileSync(path.join(clientDir, 'chunks', 'Home-OLDOLD00.js'), '/* stale */');
        fs.writeFileSync(path.join(clientDir, 'robots.txt'), 'user file');

        const ext = react({ outDir: OUT_REL, pagesDir: 'fixtures/pages', cssEntry: 'fixtures/none.css' });
        await ext.onBuild!({ rootDir: cwd, appDir: path.resolve(cwd, 'test'), isProduction: true, log: noopLog } as any);

        const m = JSON.parse(fs.readFileSync(path.join(serverDir, 'manifest.json'), 'utf-8'));
        expect(m.version).toBe(1);
        expect(m.build).toMatch(/^[A-Z0-9]{8}$/);
        expect(fs.existsSync(path.join(clientDir, m.entry))).toBe(true);
        expect(m.css[0]).toMatch(/^styles-[A-Z0-9]{8}\.css$/);
        expect(fs.existsSync(path.join(clientDir, m.css[0]))).toBe(true);
        expect(Object.keys(m.pages).sort()).toEqual(['Home', 'admin/Dashboard']);
        // The manifest is never in the publicly served directory.
        expect(fs.existsSync(path.join(clientDir, 'manifest.json'))).toBe(false);
        // Stale generated files are gone; user files are untouched.
        expect(fs.existsSync(path.join(clientDir, 'client.js'))).toBe(true);
        expect(fs.existsSync(path.join(clientDir, 'assets', 'logo.png'))).toBe(true);
        expect(fs.existsSync(path.join(clientDir, 'client-OLDOLD00.js'))).toBe(false);
        expect(fs.existsSync(path.join(clientDir, 'chunks', 'Home-OLDOLD00.js'))).toBe(false);
        expect(fs.existsSync(path.join(clientDir, 'robots.txt'))).toBe(true);
    });

    it('fails the build when the client bundle cannot be built', async () => {
        const spy = jest.spyOn(bundlerModule, 'buildClientBundle').mockRejectedValue(new Error('broken page'));
        const ext = react({ outDir: OUT_REL, pagesDir: 'fixtures/pages', tailwind: false });
        await expect(
            ext.onBuild!({ rootDir: cwd, appDir: path.resolve(cwd, 'test'), isProduction: true, log: noopLog } as any),
        ).rejects.toThrow('broken page');
        spy.mockRestore();
    });
});
