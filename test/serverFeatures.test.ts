import * as fs from 'fs';
import * as path from 'path';
jest.mock('../src/tailwind', () => ({ ...jest.requireActual('../src/tailwind'), compileCss: jest.fn(async () => 'body{}') }));
import express from 'express';
import type { AddressInfo } from 'net';
import { react, isClientNavigation } from '../src/index';
import { mergeTags, renderTag } from '../src/document';

const TMP = path.join(__dirname, '.tmp-features');
const cwd = process.cwd();
const quiet = () => ({ Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() });
const NAV = { 'X-Kusto-React-Nav': '1' };

const FILES: Record<string, string> = {
    'app/views/_app.tsx': `import './_app.css'; import { publicEnv } from '@expressjs-kusto/react/client';
        export default function App({ page, pageProps, children }: any) { return <div id="app" data-page={page} data-n={pageProps.n} data-env={publicEnv('PUB')} data-secret={String(publicEnv('SECRET_X'))}>{children}</div>; }`,
    'app/views/_app.css': '.app-only{color:red}',
    'app/views/Home.tsx': `import './home.css'; import text from './note.md';
        const Outer = ({ children }: any) => <section id="outer">{children}</section>;
        const Inner = ({ children, page }: any) => <section id="inner" title={page}>{children}</section>;
        function Home(p: any) { return <h1>home {p.n} {text}</h1>; }
        Home.layout = [Outer, Inner];
        export default Home;`,
    'app/views/home.css': '.home-only{color:blue}',
    'app/views/note.md': 'NOTE',
    'app/views/NotFound.tsx': `export default function NotFound(p: any) { return <h1>no {p.path}</h1>; }`,
    'app/views/Boom.tsx': `export default function Boom() { throw new Error('render boom'); }`,
};

let ext: any;
let base: string;
let close: () => void;
let html: (url: string, headers?: Record<string, string>) => Promise<{ status: number; body: string; headers: Headers }>;
const onError = jest.fn();
const fail = (message: string): never => { throw new Error(message); };
let rule: (nav: any) => boolean = () => true;
const log = quiet();

const boot = (body: string): any => JSON.parse(/<script id="__KUSTO_DATA__"[^>]*>([\s\S]*?)<\/script>/.exec(body)![1]);

/** The framework's handler wrapper, reduced to what an extension sees. */
const coreWrap = (handler: any) => async (req: any, res: any, next: any) => {
    try {
        await handler(req, res, { mail: 'mail' }, 'repo', 'db');
    } catch (error) {
        next(error);
    }
};

beforeAll(async () => {
    fs.rmSync(TMP, { recursive: true, force: true });
    for (const [name, content] of Object.entries(FILES)) {
        fs.mkdirSync(path.dirname(path.join(TMP, name)), { recursive: true });
        fs.writeFileSync(path.join(TMP, name), content);
    }
    process.env.PUB = 'visible </script>';
    process.env.SECRET_X = 'hidden';
    const outDir = path.relative(cwd, path.join(TMP, 'out'));
    const seen: any[] = [];
    ext = react({
        pagesDir: path.relative(path.join(cwd, 'src/app'), path.join(TMP, 'app/views')),
        app: path.relative(path.join(cwd, 'src/app'), path.join(TMP, 'app/views/_app.tsx')),
        outDir, production: true, ssr: true, publicEnv: ['PUB', 'NOT_SET'],
        head: [{ tag: 'meta', attrs: { name: 'description', content: 'site' } }, { tag: 'script', text: 'window.theme=1' }],
        document: ({ page, req }) => (req.query.breakdoc ? fail('doc down') : { head: [{ tag: 'meta', attrs: { property: 'og:site_name', content: page } }] }),
        clientNavigation: (nav) => rule(nav),
        onError: (error, ctx) => onError((error as Error).message, ctx.phase, ctx.page, ctx.route, ctx),
        esbuild: (o, ctx) => { seen.push(ctx.side); o.loader['.md'] = 'text'; o.format = 'iife'; o.plugins = []; o.outdir = '/nowhere'; },
    });
    await ext.onBuild({ rootDir: cwd, appDir: path.join(cwd, 'src/app'), isProduction: true, log });
    expect(seen.sort()).toEqual(['client', 'server']);

    const app = express();
    const late: (() => void)[] = [];
    const route = (at: string, page: string, options?: any) => {
        const router = express.Router();
        const ctx: any = { router, basePath: '', wrapHandler: coreWrap, registerDocumentation: jest.fn() };
        ext.routerMethods.GET_REACT(ctx, page, options);
        late.push(() => { ctx.basePath = at; app.use(at || '/', router); });
    };
    await ext.onInit({ app, config: {}, registerMiddleware: () => {}, log });
    app.use((_req, res, next) => { res.locals.cspNonce = 'N0'; next(); });
    route('', 'Home', { props: { n: 1 } });
    route('/di', 'Home', {
        props: (req: any, res: any, injected: any, repo: any, db: any) => { res.set('X-Robots-Tag', 'noindex'); return { n: [injected.mail, repo, db].join('/') }; },
        title: (props: any, req: any) => `T ${props.n} ${req.query.q ?? ''}`,
    });
    route('/posts', 'Home', { path: '/:id', props: (req: any) => ({ n: req.params.id }) });
    route('/missing', 'NotFound', { props: (_req: any, res: any) => { res.status(404); return { path: 'x' }; } });
    route('/gone', 'NotFound', { status: 410 });
    route('/found', 'Home', { status: 404, props: (_req: any, res: any) => { res.status(200); return { n: 'found' }; } });
    app.use('/early404', (_req, res, next) => { res.status(404); next(); });
    route('/early404/set', 'Home', { props: (_req: any, res: any) => { res.status(404); return { n: 1 }; } });
    route('/early404/unset', 'Home', { props: () => ({ n: 1 }) });
    route('/st-throw', 'Home', { props: (_req: any, res: any) => { res.status(404); throw new Error('no record'); } });
    route('/big', 'Home', { props: (_req: any, res: any) => { res.status(404); return { a: BigInt(1) }; } });
    route('/gone-doc', 'Home', { status: 410, document: () => fail('doc') });
    route('/partial', 'Home', { props: (_req: any, res: any) => { res.write('part'); throw new Error('mid-stream'); } });
    route('/redirect', 'Home', { props: (_req: any, res: any) => { res.redirect('/di'); } });
    route('/doc', 'Home', {
        clientNavigation: false,
        props: (req: any) => ({ n: 'token' }),
        document: ({ req, props, title }: any) => ({
            head: [{ tag: 'meta', attrs: { name: 'description', content: `page "${title}" ${props.n}` } }],
            bodyEnd: [{ tag: 'div', attrs: { id: 'host', 'data-q': req.query.q } }],
            htmlAttrs: { lang: 'ko', class: 'dark' },
            bodyAttrs: { 'data-x': 1 },
        }),
    });
    route('/bad-doc', 'Home', { document: () => ({ head: [{ tag: 'a', attrs: { onclick: 'x' } }] }) });
    route('/boom', 'Boom');
    route('/bad-props', 'Home', { props: () => { throw new Error('db down'); } });
    late.forEach((fn) => fn());
    app.use((req, res, next) => { ext.render(req, res, 'NotFound', { status: 404, title: 'Nope', props: { path: req.path } }).catch(next); });
    app.use((err: any, _req: any, res: any, _next: any) => { res.status(res.statusCode >= 400 ? res.statusCode : 500).send(`handler: ${err.message}`); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => { server.closeAllConnections?.(); server.close(); };
    html = async (url, headers = {}) => {
        const res = await fetch(base + url, { headers, redirect: 'manual' });
        return { status: res.status, body: await res.text(), headers: res.headers };
    };
});
afterAll(() => {
    close?.();
    delete process.env.PUB;
    delete process.env.SECRET_X;
    fs.rmSync(TMP, { recursive: true, force: true });
});
beforeEach(() => { onError.mockReset(); rule = () => true; });

describe('app component, layouts, publicEnv, esbuild option', () => {
    it('renders the app and the layouts around the page on the server', async () => {
        const { body } = await html('/');
        const root = /<div id="root">([\s\S]*?)<\/div>\s*<script id=/.exec(body)![1];
        expect(root).toMatch(/^<div id="app" data-page="Home" data-n="1"[^>]*><section id="outer"><section id="inner" title="Home"><h1>home/);
        expect(root).toContain('NOTE'); // the .md loader from the esbuild option, in the server bundle
        expect(root).toContain('data-secret="undefined"');
        expect(root).toContain('data-env="visible &lt;/script&gt;"');
        expect(boot(body).env).toEqual({ PUB: 'visible </script>' });
    });

    it('the app is no page; its CSS is linked everywhere, apart from page CSS', async () => {
        const manifest = JSON.parse(fs.readFileSync(path.join(TMP, 'out-server/manifest.json'), 'utf8'));
        expect(Object.keys(manifest.pages).sort()).toEqual(['Boom', 'Home', 'NotFound']);
        const read = (f: string) => fs.readFileSync(path.join(TMP, 'out', f), 'utf8');
        expect(manifest.css.map(read).join('')).toContain('.app-only');
        expect(manifest.css.map(read).join('')).not.toContain('.home-only');
        expect(manifest.pages.Home.css.map(read).join('')).toContain('.home-only');
        expect((await html('/gone')).body).toContain(manifest.css[manifest.css.length - 1]);
    });
});

describe('props, title, path and status', () => {
    it('props gets the framework services and the response; title sees the props', async () => {
        const { body, headers } = await html('/di?q=<b>');
        expect(body).toContain('mail/repo/db');
        expect(headers.get('x-robots-tag')).toBe('noindex');
        expect(body).toContain('<title>T mail/repo/db &lt;b&gt;</title>');
        expect(JSON.parse((await html('/di', NAV)).body).title).toBe('T mail/repo/db ');
    });

    it('path serves below the route file and is sent to the browser', async () => {
        const { status, body } = await html('/posts/7');
        expect(status).toBe(200);
        expect(boot(body).props).toEqual({ n: '7' });
        expect(boot(body).routes).toContain('/posts/:id');
        const ctx: any = { router: { get: jest.fn() }, registerDocumentation: jest.fn() };
        expect(() => ext.routerMethods.GET_REACT(ctx, 'Home', { path: 'x' })).toThrow(/path must be/);
    });

    it('status comes from props, then the option, for documents and navigations', async () => {
        for (const headers of [{}, NAV]) {
            expect((await html('/missing', headers)).status).toBe(404);
            expect((await html('/gone', headers)).status).toBe(410);
        }
        expect(JSON.parse((await html('/missing', NAV)).body).page).toBe('NotFound');
        expect((await html('/found')).status).toBe(200);
        expect((await html('/early404/set')).status).toBe(404);
        expect((await html('/early404/unset')).status).toBe(200);
        expect((await html('/redirect')).headers.get('location')).toBe('/di');
    });
});

describe('ext.render and ext.build', () => {
    it('renders a page with a status from any handler', async () => {
        const { status, body, headers } = await html('/nope');
        expect(status).toBe(404);
        expect(body).toContain('no <!-- -->/nope');
        expect(body).toContain('<title>Nope</title>');
        expect(headers.get('cache-control')).toBe('private, no-cache');
        expect(boot(body).build).toBe(ext.build);
        expect(ext.build).not.toBe('');
    });

    it('never answers a navigation with JSON', async () => {
        const res = await html('/nope', NAV);
        expect([res.status, res.body]).toEqual([404, '']);
    });
});

describe('document hook', () => {
    it('merges site, extension and route tags, escapes, and adds the nonce', async () => {
        const { body } = await html('/doc?q=%22%3E%3Cimg%20src=x%3E');
        expect(body).toContain('<html lang="ko" class="dark">');
        expect(body).toContain('<body data-x="1">');
        expect(body.match(/name="description"/g)).toHaveLength(1);
        expect(body).toContain('content="page &quot;Kusto React&quot; token"');
        expect(body).toContain('<meta property="og:site_name" content="Home">');
        expect(body).toContain('<script nonce="N0">window.theme=1</script>');
        expect(body).toMatch(/<\/div>\n<div id="host" data-q="&quot;&gt;&lt;img src=x&gt;"><\/div>\n<script id="__KUSTO_DATA__"/);
    });

    it('a bad tag is an error, never markup', async () => {
        const { status, body } = await html('/bad-doc');
        expect(status).toBe(500);
        expect(body).toContain('event handler');
        expect(onError).toHaveBeenCalledWith(expect.stringContaining('event handler'), 'document', 'Home', '/bad-doc', expect.anything());
        expect(() => react({ head: [{ tag: 'script', text: '</script>' }] })).toThrow(/must not contain/);
    });

    it.each([
        [{ tag: 'img src=x' }], [{ tag: 'p', attrs: { 'a b': 1 } }], [{ tag: 'iframe', attrs: { srcdoc: 'x' } }],
        [{ tag: 'a', attrs: { href: 'java\nscript:alert(1)' } }], [{ tag: 'a', attrs: { 'xlink:href': ' javascript:1' } }],
        [{ tag: 'script', attrs: { src: 'data:text/javascript,1' } }], [{ tag: 'style', text: '</STYLE>' }],
        [{ tag: 'meta', attrs: { 'http-equiv': 'refresh', content: '0; url=javascript:1' } }], [{ tag: 'title', text: 'x' }],
        [{ tag: 'div', children: [{ tag: 'b', attrs: { onClick: '1' } }] }], [{ tag: 'meta', text: 'x' }],
    ])('refuses %j', (tag) => expect(() => renderTag(tag as any)).toThrow('[kusto-react]'));

    it('keeps repeated tags of one list and JSON inside its script', () => {
        const colors = [{ tag: 'meta', attrs: { name: 'theme-color', content: 'a', media: 'light' } }, { tag: 'meta', attrs: { name: 'theme-color', content: 'b', media: 'dark' } }];
        const images = [1, 2].map((n) => ({ tag: 'meta', attrs: { property: 'og:image', content: n } }));
        expect(mergeTags(colors, images)).toHaveLength(4);
        expect(mergeTags(images, [images[0]])).toHaveLength(1);
        expect(renderTag({ tag: 'script', json: { a: '</script>' } })).toBe('<script type="application/json">{"a":"\\u003c/script\\u003e"}</script>');
    });
});

describe('clientNavigation', () => {
    it('false: refuses the JSON, leaves the page out of the lists, keeps props out of history', async () => {
        const res = await html('/doc', NAV);
        expect([res.status, res.body]).toEqual([409, '']);
        const refresh = (page: string) => html('/doc', { ...NAV, 'X-Kusto-React-Reload': '1', 'X-Kusto-React-From': `${page} %2Fdoc` });
        expect((await refresh('Home')).status).toBe(200); // reload() is no navigation
        expect((await refresh('Boom')).status).toBe(409);
        const data = boot((await html('/doc')).body);
        expect(data.ephemeral).toBe(true);
        expect(data.routes).not.toContain('/doc');
        expect(data.noPrefetch).toContain('/doc');
        expect(boot((await html('/')).body).ephemeral).toBeUndefined();
    });

    it('a function decides with the page the navigation starts from', async () => {
        const seen: any[] = [];
        rule = (nav) => { seen.push([nav.from, nav.to]); return nav.from?.page === 'Home'; };
        const from = (page: string) => ({ ...NAV, 'X-Kusto-React-From': `${encodeURIComponent(page)} ${encodeURIComponent('/a?b=한')}` });
        expect((await html('/di?x=1', from('Home'))).status).toBe(200);
        expect((await html('/di', from('admin/한'))).status).toBe(409);
        expect((await html('/di', { ...NAV, 'X-Kusto-React-From': '%zz x' })).status).toBe(409);
        expect((await html('/di')).status).toBe(200); // documents are never asked about
        expect(seen).toEqual([
            [{ page: 'Home', url: '/a?b=한' }, { page: 'Home', url: '/di?x=1' }],
            [{ page: 'admin/한', url: '/a?b=한' }, { page: 'Home', url: '/di' }],
            [null, { page: 'Home', url: '/di' }],
        ]);
        expect(isClientNavigation({ get: () => '1' })).toBe(true);
        expect(isClientNavigation({})).toBe(false);
    });
});

describe('onError', () => {
    it('hears about failures; by default SSR falls back and props errors reach the app', async () => {
        const boom = await html('/boom');
        expect([boom.status, boot(boom.body).ssr]).toEqual([200, false]);
        expect(onError).toHaveBeenLastCalledWith('render boom', 'render', 'Boom', '/boom', expect.anything());
        const props = await html('/bad-props');
        expect([props.status, props.body]).toEqual([500, 'handler: db down']);
        expect(onError).toHaveBeenLastCalledWith('db down', 'props', 'Home', '/bad-props', expect.anything());
    });

    it('an error after the response has started still reaches the app', async () => {
        await expect(html('/partial')).rejects.toThrow(); // the connection is closed, not left open
        expect(onError).toHaveBeenLastCalledWith('mid-stream', 'props', 'Home', '/partial', expect.anything());
    });

    it('may answer with a page; a failure of that page is not reported again', async () => {
        onError.mockImplementation((_m, _p, _page, _r, { req, res }) => ext.render(req, res, 'NotFound', { status: 503, props: { path: 'err' } }));
        expect((await html('/bad-props')).status).toBe(503);
        onError.mockClear();
        const res = await html('/bad-props?breakdoc=1');
        expect([res.status, res.body, onError.mock.calls.length]).toEqual([500, 'handler: doc down', 1]);
        onError.mockClear();
        expect((await html('/boom')).status).toBe(503);
        expect(onError).toHaveBeenCalledTimes(1);
    });

    it('the error handler sees the status props chose, but not that of a page that failed later', async () => {
        for (const headers of [{}, NAV]) {
            expect((await html('/st-throw', headers)).status).toBe(404);
            expect((await html('/big', headers)).status).toBe(500);
        }
        expect((await html('/gone-doc')).status).toBe(500);
    });

    it('may still be sending its answer when it returns true', async () => {
        fs.writeFileSync(path.join(TMP, 'err.txt'), 'from a file');
        onError.mockImplementation((_m, _p, _page, _r, { res }) => { res.status(502).sendFile(path.join(TMP, 'err.txt'), { dotfiles: 'allow' }); return true; });
        const res = await html('/bad-props');
        expect([res.status, res.body]).toEqual([502, 'from a file']);
    });

    it('may throw to answer with an error', async () => {
        onError.mockImplementation(() => { throw new Error('no csr'); });
        const res = await html('/boom');
        expect([res.status, res.body]).toEqual([500, 'handler: no csr']);
    });
});

describe('builds', () => {
    const DIR = path.join(TMP, 'b');
    const build = async (name: string, files: Record<string, string>, options: any = {}, app = 'views/_app.tsx') => {
        const root = path.join(DIR, name);
        for (const [f, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
            fs.writeFileSync(path.join(root, f), content);
        }
        const ext = react({ production: true, tailwind: false, outDir: path.relative(cwd, path.join(root, 'out')), app, ...options });
        const warn = quiet();
        await ext.onBuild!({ rootDir: cwd, appDir: root, isProduction: true, log: warn });
        const manifest = JSON.parse(fs.readFileSync(path.join(root, 'out-server/manifest.json'), 'utf8'));
        const css = (list: string[]) => list.map((f) => fs.readFileSync(path.join(root, 'out', f), 'utf8')).join('');
        const all = fs.readdirSync(path.join(root, 'out'), { recursive: true }).map(String);
        return { root, manifest, css, all };
    };
    const APP = `export default function App({ children }: any) { return children; }`;
    const PAGE = `export default function P() { return null; }`;

    it('CSS the app and a page share stays in the app\'s sheet, so the app\'s overrides hold', async () => {
        const { manifest, css, all } = await build('order', {
            'views/_app.tsx': `import '../ui/Btn'; import './app.css'; ${APP}`,
            'views/app.css': '.btn{color:green}',
            'ui/Btn.tsx': `import './btn.css'; import s from './c.module.css'; export const Btn = () => <b className={'btn ' + s.x}/>;`,
            'ui/btn.css': '.btn{color:red}',
            'ui/c.module.css': '.x{top:1px}',
            'views/P.tsx': `import { Btn } from '../ui/Btn'; import './p.css'; export default function P() { return <Btn/>; }`,
            'views/p.css': '.p{color:blue}',
            'views/Q.tsx': `import { Btn } from '../ui/Btn'; export default function Q() { return <Btn/>; }`,
        });
        expect(css(manifest.css)).toMatch(/\.btn\{color:red\}.*\.btn\{color:green\}/s);
        expect(css(manifest.css)).toContain('top:1px');
        expect(css(manifest.pages.P.css).trim()).toBe('.p{color:#00f}');
        expect(css(manifest.pages.Q.css).trim()).toBe('');
        // Nothing unused is left in the public folder (the entry's own sheet with all CSS aside).
        const sheets = all.filter((f) => f.endsWith('.css') && f.startsWith('chunks'));
        expect(sheets.length).toBeLessThanOrEqual(1 + 1 + 1);
    });

    it('a file the scan cannot read does not turn helpers into public pages', async () => {
        const files = {
            'views/_app.tsx': APP,
            'views/P.js': `import { h } from './h'; export default function P() { return <b>{h()}</b>; }`,
            'views/h.js': `export const h = () => <i/>;`,
            'views/P.data.ts': `export const key = 'sk_live_SECRET';`,
            'views/Odd.js': `%%default%%`,
        };
        const plugin = { name: 'odd', setup(b: any) { b.onLoad({ filter: /Odd\.js$/ }, () => ({ contents: 'export const notAPage = 1', loader: 'js' })); } };
        const { root, manifest, all } = await build('scan', files, { esbuild: (o: any) => { o.loader['.js'] = 'jsx'; o.plugins.unshift(plugin); } });
        expect(Object.keys(manifest.pages)).toEqual(['P']);
        for (const f of all.filter((n) => n.endsWith('.js'))) expect(fs.readFileSync(path.join(root, 'out', f), 'utf8')).not.toContain('sk_live');
    });

    it('keeps a page\'s own copy of CSS the app applies only conditionally, and app overrides of plugin CSS', async () => {
        const vcss = { name: 'vcss', setup(b: any) {
            b.onResolve({ filter: /\.vcss$/ }, (a: any) => ({ path: a.path.replace('./', ''), namespace: 'vns' }));
            b.onLoad({ filter: /.*/, namespace: 'vns' }, () => ({ contents: '.v{color:red}', loader: 'css' }));
        } };
        const { manifest, css } = await build('cond', {
            'views/_app.tsx': `import './app.css'; import './btn.vcss'; import './over.css'; ${APP}`,
            'views/app.css': `@import './narrow.css' (max-width: 600px); @import './always.css';`,
            'views/narrow.css': '.menu{display:none}',
            'views/always.css': '.always{top:0}',
            'views/over.css': '.v{color:green}',
            'views/P.tsx': `import './narrow.css'; import './always.css'; import './btn.vcss'; ${PAGE}`,
        }, { esbuild: (o: any) => { o.plugins.push(vcss); } });
        expect(css(manifest.css)).toMatch(/\.v\{color:red\}.*\.v\{color:green\}/s);
        expect(css(manifest.pages.P.css).trim()).toBe('.menu{display:none}');
    });

    it('class names esbuild picks itself still fit the page\'s sheet', async () => {
        const local = { name: 'local', setup(b: any) { b.onLoad({ filter: /\.lcss$/ }, (a: any) => ({ contents: fs.readFileSync(a.path, 'utf8'), loader: 'local-css' })); } };
        const { root, manifest, css } = await build('local', {
            'views/_app.tsx': `import './base.css'; import * as s from './a.lcss'; export default function App({ children }: any) { return <i className={s.one + s.two}>{children}</i>; }`,
            'views/base.css': '.base{top:0}',
            'views/a.lcss': '.one{top:1px}.two{top:2px}',
            'views/P.tsx': `import './base.css'; import * as s from './p.lcss'; export default function P() { return <b className={s.zed + ' ' + s.alpha + s.alpha}/>; }`,
            'views/p.lcss': '.alpha{color:red}.zed{top:8px}',
        }, { esbuild: (o: any) => { o.plugins.unshift(local); } });
        const js = fs.readFileSync(path.join(root, 'out', manifest.pages.P.js[0]), 'utf8');
        const name = /\.([\w-]+)\{top:8px\}/.exec(css(manifest.pages.P.css))![1];
        expect(js).toContain(`"${name}"`);
    });

    it('a project opened through a link gets all its files', async () => {
        const real = path.join(DIR, 'real');
        const link = path.join(DIR, 'linked');
        for (const [f, c] of Object.entries({ '_app.tsx': `import './app.css'; ${APP}`, 'app.css': '.a{top:0}', 'P.tsx': `import './app.css'; import './p.css'; ${PAGE}`, 'p.css': '.p{top:1px}' })) {
            fs.mkdirSync(path.join(real, 'views'), { recursive: true });
            fs.writeFileSync(path.join(real, 'views', f), c);
        }
        fs.symlinkSync(real, link, 'junction');
        try {
            const { manifest, css } = await build('linked', {});
            expect(css(manifest.css)).toContain('.a{top:0}');
            expect(css(manifest.pages.P.css).trim()).toBe('.p{top:1px}');
            expect(manifest.pages.P.js).toHaveLength(1);
        } finally {
            fs.unlinkSync(link);
        }
    });

    it('what the app composes from another module is not repeated in a page\'s sheet', async () => {
        const { manifest, css } = await build('composes', {
            'views/_app.tsx': `import s from './a.module.css'; export default function App({ children }: any) { return <b className={s.a}>{children}</b>; }`,
            'views/a.module.css': `@import './wide.css' (min-width: 900px); .a{composes:base from './base.module.css';color:red}`,
            'views/base.module.css': `@import './plain.css'; .base{color:blue}`,
            'views/plain.css': '.plain{top:0}',
            'views/wide.css': '.wide{top:0}',
            'views/P.tsx': `import s from './p.module.css'; import './wide.css'; export default function P() { return <i className={s.p}/>; }`,
            'views/p.module.css': `.p{composes:base from './base.module.css';color:green}`,
        });
        expect(css(manifest.css)).toMatch(/base.*color:(blue|#00f).*color:red/s);
        expect(css(manifest.pages.P.css)).toMatch(/^\.p_\w+\{color:green\}\s*\.wide\{top:0\}\s*$/);
    });

    it('the views folder itself may be a link', async () => {
        const root = path.join(DIR, 'viewlink');
        for (const [f, c] of Object.entries({ '_app.tsx': `import './app.css'; ${APP}`, 'app.css': '.a{top:0}', 'P.tsx': `import './app.css'; import './p.css'; ${PAGE}`, 'p.css': '.p{top:1px}' })) {
            fs.mkdirSync(path.join(root, 'deeper/real'), { recursive: true });
            fs.writeFileSync(path.join(root, 'deeper/real', f), c);
        }
        fs.symlinkSync(path.join(root, 'deeper/real'), path.join(root, 'views'), 'junction');
        try {
            const { manifest, css } = await build('viewlink', {});
            expect([css(manifest.css).trim(), css(manifest.pages.P.css).trim()]).toEqual(['.a{top:0}', '.p{top:1px}']);
        } finally {
            fs.unlinkSync(path.join(root, 'views'));
        }
    });

    it('without splitting the app\'s CSS comes before the pages\', and one broken page is quick to report', async () => {
        const files: Record<string, string> = { 'views/_app.tsx': `import './a.css'; ${APP}`, 'views/a.css': 'h1{color:#111}', 'views/P.tsx': `import './p.css'; ${PAGE}`, 'views/p.css': 'h1{color:#222}' };
        const { manifest, css } = await build('nosplit', files, { splitting: false, esbuild: (o: any) => { o.outExtension = { '.js': '.mjs' }; } });
        expect(css(manifest.css)).toMatch(/#111.*#222/s);
        for (let i = 0; i < 60; i++) files[`views/G${i}.tsx`] = PAGE;
        files['views/Bad.tsx'] = 'export default () => <i>';
        let builds = 0; // every build that uses the app's plugins
        const count = { name: 'count', setup() { builds++; } };
        await expect(build('broken', files, { esbuild: (o: any) => { o.plugins.push(count); } })).rejects.toThrow(/Bad\.tsx/);
        expect(builds).toBeGreaterThan(0);
        expect(builds).toBeLessThan(15);
    });

    it('finds the app through a linked folder', async () => {
        const shared = path.join(DIR, 'shared');
        fs.mkdirSync(shared, { recursive: true });
        fs.writeFileSync(path.join(shared, 'App.tsx'), `import './a.css'; ${APP}`);
        fs.writeFileSync(path.join(shared, 'a.css'), '.linked{top:0}');
        fs.mkdirSync(path.join(DIR, 'link'), { recursive: true });
        fs.symlinkSync(shared, path.join(DIR, 'link/shell'), 'junction');
        const { manifest, css } = await build('link', { 'views/P.tsx': PAGE }, {}, 'shell/App.tsx');
        expect(css(manifest.css)).toContain('.linked');
        fs.unlinkSync(path.join(DIR, 'link/shell'));
    });

    it('an app component without a default export fails the build; CommonJS is fine', async () => {
        await expect(build('nodef', { 'views/_app.tsx': 'export const A = 1;', 'views/P.tsx': PAGE })).rejects.toThrow(/_app\.tsx has no default export/);
        const { manifest } = await build('cjs', { 'views/_app.js': 'exports.__esModule = true; exports.default = function (p) { return p.children; };', 'views/P.tsx': PAGE }, {}, 'views/_app.js');
        expect(Object.keys(manifest.pages)).toEqual(['P']);
    });
});

it('a missing app file fails the build with its name', async () => {
    const bad = react({ app: 'nope/_app.tsx', pagesDir: path.relative(path.join(cwd, 'src/app'), path.join(TMP, 'app/views')), outDir: path.relative(cwd, path.join(TMP, 'bad')) });
    await expect(bad.onBuild!({ rootDir: cwd, appDir: path.join(cwd, 'src/app'), isProduction: true, log })).rejects.toThrow(/app component .*_app\.tsx does not exist/);
});
