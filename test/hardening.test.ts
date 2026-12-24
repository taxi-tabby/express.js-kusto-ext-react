import * as fs from 'fs';
import * as path from 'path';
jest.mock('../src/tailwind', () => ({ ...jest.requireActual('../src/tailwind'), compileCss: jest.fn(async () => 'body{}') }));
import express from 'express';
import type { AddressInfo } from 'net';
import { react } from '../src/reactExtension';
import { buildClientBundle } from '../src/bundler';
import { buildServerBundle } from '../src/serverBundle';
import { compileCss } from '../src/tailwind';

const cwd = process.cwd();
const TMP = path.join(__dirname, '.tmp-hardening');
const noopLog = { Info: () => {}, Warn: () => {}, Error: () => {} };
const spyLog = () => ({ Info: jest.fn(), Warn: jest.fn(), Error: jest.fn() });
const messages = (fn: jest.Mock): string => fn.mock.calls.map((c) => c[0]).join('\n');

function files(dir: string, map: Record<string, string>): string {
    const root = path.join(TMP, dir);
    for (const [name, content] of Object.entries(map)) {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), content);
    }
    return root;
}
const page = (body: string, head = '') => `${head}\nexport default function Page() { return ${body}; }\n`;
const rel = (abs: string) => path.relative(path.resolve(cwd, 'src', 'app'), abs);
const out = (name: string) => path.relative(cwd, path.join(TMP, name)).split(path.sep).join('/');
const initCtx = (log: any = noopLog, app: any = { use: () => {} }): any => ({ app, config: {}, registerMiddleware: () => {}, log });
const buildCtx = (root: string, log: any = noopLog): any => ({ rootDir: root, appDir: path.join(root, 'app'), isProduction: true, log });

beforeAll(() => fs.mkdirSync(TMP, { recursive: true }));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** Serve routes on a real Express app, registered in the framework's order (basePath set last). */
async function serve(ext: any, register: (get: (url: string, name: string, options?: any) => void, app: any) => void) {
    const app = express();
    const late: (() => void)[] = [];
    register((url, name, options) => {
        const router = express.Router();
        const ctx: any = { router, basePath: '', registerDocumentation: () => {} };
        ext.routerMethods.GET_REACT(ctx, name, options);
        late.push(() => { ctx.basePath = url; app.use(url, router); });
    }, app);
    late.forEach((fn) => fn());
    const errors: unknown[] = [];
    app.use((err: any, _req: any, res: any, _next: any) => { errors.push(err); if (!res.headersSent) res.status(500).end(); });
    const server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return {
        errors,
        get: (url: string, headers: Record<string, string> = {}) => fetch(base + url, { headers: { connection: 'close', ...headers }, redirect: 'manual' }),
        close: () => new Promise((r) => server.close(r)),
    };
}

describe('responses on a real Express app', () => {
    const ext = react({ production: true, outDir: out('none') });
    let s: Awaited<ReturnType<typeof serve>>;
    beforeAll(async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        s = await serve(ext, (get, app) => {
            app.use('/token', (_q: any, r: any, n: any) => { r.set('Cache-Control', 'no-store'); n(); });
            app.use('/public', (_q: any, r: any, n: any) => { r.set('Cache-Control', 'public, max-age=600'); n(); });
            get('/plain', 'P');
            get('/token', 'P');
            get('/public', 'P');
            get('/chosen', 'P', { props: (req: any) => { req.res.set('Cache-Control', 'public, max-age=60'); return {}; } });
            get('/public/redirect', 'P', { props: (req: any) => { req.res.redirect('/login'); return {}; } });
            get('/public/same', 'P', { props: (req: any) => { req.res.set('Cache-Control', 'public, max-age=600'); return {}; } });
            get('/redirect', 'P', { props: (req: any) => { req.res.redirect('/login'); return {}; } });
            get('/once', 'P', { prefetch: false });
        });
    });
    afterAll(async () => { await s.close(); jest.restoreAllMocks(); });
    const cache = async (url: string, headers = {}) => (await s.get(url, headers)).headers.get('cache-control');

    it('pages are private by default; the app may choose stricter, or anything inside props()', async () => {
        expect(await cache('/plain')).toBe('private, no-cache');
        expect(await cache('/token')).toBe('no-store');
        expect(await cache('/public')).toBe('private, no-cache'); // app-wide default, not meant for pages
        expect(await cache('/public/redirect')).toBe('private, no-cache'); // never a cached login redirect
        expect(await cache('/public/same')).toBe('public, max-age=600');
        expect(await cache('/chosen')).toBe('public, max-age=60');
        expect(await cache('/chosen', { 'X-Kusto-React-Nav': '1' })).toBe('private, no-store');
    });

    it('props() may redirect: one response, no error', async () => {
        const res = await s.get('/redirect');
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('/login');
        expect(res.headers.get('vary')).toContain('X-Kusto-React-Nav');
        expect(s.errors).toEqual([]);
    });

    it('tells the browser which routes must not be prefetched', async () => {
        const html = await (await s.get('/plain')).text();
        const data = JSON.parse(html.match(/type="application\/json">([\s\S]*?)<\/script>/)![1]);
        expect(data.noPrefetch).toEqual(['/once']);
        expect(data.routes).toContain('/redirect');
    });
});

describe('page names', () => {
    it('reports a name that is not in the build while routes load, with a suggestion', async () => {
        const pages = files('names/app/views', { 'Home.tsx': page('<p/>'), 'admin/Users.tsx': page('<p/>') });
        const log = spyLog();
        const ext = react({ tailwind: false, watch: false, pagesDir: rel(pages), outDir: out('names-out') });
        await ext.onInit!(initCtx(log));
        const ctx: any = { router: { get: () => {} }, basePath: '', registerDocumentation: () => {} };
        ext.routerMethods!.GET_REACT(ctx, 'Home');
        expect(log.Error).not.toHaveBeenCalled();
        ext.routerMethods!.GET_REACT(ctx, 'Hmoe');
        expect(messages(log.Error)).toContain('Did you mean "Home"?');
        ext.routerMethods!.GET_REACT(ctx, 'SomethingElse');
        expect(messages(log.Error)).toContain('A page is a file under');
    });
});

describe('CSS', () => {
    it('a page links its own CSS only; without splitting every page gets all of it', async () => {
        const pagesDir = files('css', { 'Plain.tsx': page('<p/>'), 'Dark.tsx': page('<p/>', `import './dark.css';`), 'dark.css': 'body{background:#000}' });
        const split = await buildClientBundle({ pagesDir, outDir: path.join(TMP, 'css-out'), production: true });
        expect(split.entryCss).toEqual([]);
        expect(split.pageAssets.Plain.css).toEqual([]);
        expect(split.pageAssets.Dark.css).toHaveLength(1);
        const single = await buildClientBundle({ pagesDir, outDir: path.join(TMP, 'css-out1'), production: true, splitting: false });
        expect(single.entryCss).toHaveLength(1);
    });

    it('CSS Modules: server-rendered class names exist in the minified stylesheet', async () => {
        const pagesDir = files('mod', {
            'A.tsx': page('<p className={s.box}><b className={title}/></p>', `import s, { title } from './ui/a.module.css';`),
            'B.tsx': page('<p className={s.box}/>', `import s from './a.module.css';`),
            'a.module.css': '.box{color:green}',
            'ui/a.module.css': `@import './reset.css';\n.box{composes:base from '../shared/base.module.css';color:red;background:url(./dot.png);animation:spin 1s}\n.title{color:blue}\n@keyframes spin{to{opacity:0}}`,
            'ui/reset.css': '.plain-global{margin:0}',
            'ui/dot.png': 'png',
            'shared/base.module.css': '.base{color:gray}',
        });
        const client = await buildClientBundle({ pagesDir, outDir: path.join(TMP, 'mod-out'), production: true, publicPath: '/r' });
        const { outFile } = await buildServerBundle({ pagesDir, outFile: path.join(TMP, 'mod-server/server.cjs'), production: true, publicPath: '/r' });
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { renderPage } = require(outFile);
        const sheet = (p: string) => client.pageAssets[p].css.map((f) => fs.readFileSync(path.join(TMP, 'mod-out', f), 'utf8')).join('');
        for (const p of ['A', 'B']) {
            const classes = [...renderPage(p, {}, '/').matchAll(/class="([^"]+)"/g)].flatMap((m: any) => m[1].split(' '));
            expect(classes.length).toBe(p === 'A' ? 3 : 1);
            for (const c of classes) expect(sheet(p)).toContain('.' + c);
        }
        const a = sheet('A');
        expect(a).toContain('.plain-global');
        expect(a).toMatch(/url\("?\/r\/assets\/dot-/);
        expect(a.indexOf('gray')).toBeLessThan(a.indexOf('red')); // composed rules come first
        expect(sheet('B')).not.toContain('gray');
    });
});

describe('CSS Modules edge cases', () => {
    const build = async (name: string, map: Record<string, string>) => {
        const pagesDir = files(name, map);
        const r = await buildClientBundle({ pagesDir, outDir: path.join(TMP, name + '-out'), production: false });
        const read = (ext: string) => r.files.filter((f) => f.endsWith(ext)).map((f) => fs.readFileSync(path.join(TMP, name + '-out', f), 'utf8')).join('\n');
        return { ...r, css: read('.css'), js: read('.js') };
    };

    it('a composed module keeps its own @import, is emitted once, and is watched', async () => {
        const r = await build('cm-import', {
            'P.tsx': page('<p className={a.x + b.base}/>', `import a from './ui/a.module.css'; import b from './shared/base.module.css';`),
            'ui/a.module.css': `.x{composes:base from '../shared/base.module.css';color:red}`,
            'ui/reset.css': '.WRONG{top:0}',
            'shared/base.module.css': `@import './reset.css';\n.base{color:gray}`,
            'shared/reset.css': '.right{top:0}',
        });
        expect(r.css).toContain('.right');
        expect(r.css).not.toContain('WRONG');
        const sheet = r.pageAssets.P.css.map((f) => fs.readFileSync(path.join(TMP, 'cm-import-out', f), 'utf8')).join('');
        expect(sheet.match(/color: gray/g)).toHaveLength(1);
        expect(r.inputs.map((f) => path.basename(f))).toContain('base.module.css');
    });

    it('names stay unique for files that start with a digit or are not ASCII, and all classes are exported', async () => {
        const r = await build('cm-names', {
            'P.tsx': page('<p className={a.x + b.x + c["my-c"]}/>', `import a from './404.module.css'; import b from './한글.module.css'; import * as c from './c.module.css';`),
            '404.module.css': '.x{color:red}',
            '한글.module.css': '.x{color:blue}',
            'c.module.css': '.my-c{top:0}',
        });
        const names = [...r.css.matchAll(/^\.(\S+) \{/gm)].map((m) => m[1]);
        expect(new Set(names).size).toBe(3);
        for (const n of names) expect(n).toMatch(/^[A-Za-z]\w*_[0-9a-f]{8}_/);
        expect(r.js).toMatch(/c_[0-9a-f]{8}_my-c/);
    });

    it('errors name the stylesheet and line', async () => {
        const head = `import s from './a.module.css';`;
        const error = async (name: string, css: string) => {
            const e: any = await build(name, { 'P.tsx': page('<p className={s.x}/>', head), 'a.module.css': css }).catch((x) => x);
            return `${e.errors[0].location?.file}:${e.errors[0].location?.line} ${e.errors[0].text}`;
        };
        expect(await error('cm-e1', `.a{top:0}\n.x{\ncomposes: y from './gone.module.css';}`)).toMatch(/a\.module\.css:3 Could not resolve/);
        expect(await error('cm-e2', `.a{top:0}\n.x{background:url(./gone.png)}`)).toMatch(/a\.module\.css:2 Could not resolve/);
    });
});

describe('SSR isolation', () => {
    it('a module that fails at load time only affects the pages that import it', async () => {
        const pagesDir = files('iso', {
            'Good.tsx': page('<p>good</p>'),
            'Bad.tsx': page('<p>bad</p>', `const w = window.innerWidth; console.log(w);`),
            'cjs.js': `const { createElement } = require('react'); module.exports = () => createElement('i');`,
            'helper.ts': 'export const w = window.innerWidth;',
        });
        const { outFile, pages } = await buildServerBundle({ pagesDir, outFile: path.join(TMP, 'iso-server/server.cjs'), production: true });
        expect(pages).toHaveLength(3);
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { renderPage } = require(outFile);
        expect(() => renderPage('Bad', {}, '/')).toThrow(/window/);
        expect(() => renderPage('Bad', {}, '/')).toThrow(/window/); // remembered, not half-initialized
        expect(renderPage('Good', {}, '/')).toContain('good');
        expect(renderPage('cjs', {}, '/')).toContain('<i>');
    });
});

describe('production build fails loudly', () => {
    const project = (name: string) => files(name, { 'app/views/Home.tsx': page('<p/>') });

    it('on a stylesheet error', async () => {
        (compileCss as jest.Mock).mockRejectedValueOnce(new Error('bad css'));
        await expect(react({ outDir: 'o' }).onBuild!(buildCtx(project('fail-css')))).rejects.toThrow('bad css');
    });

    it('on a server bundle error when ssr is the default; otherwise it is logged', async () => {
        const root = files('fail-ssr', { 'app/views/Home.tsx': page('<p/>') });
        fs.mkdirSync(path.join(root, 'o-server', 'server.cjs'), { recursive: true }); // cannot be written
        await expect(react({ outDir: 'o', ssr: true }).onBuild!(buildCtx(root))).rejects.toThrow();
        const log = spyLog();
        await react({ outDir: 'o' }).onBuild!(buildCtx(root, log));
        expect(messages(log.Error)).toContain('server bundle build failed');
    });
});

describe('dev never replaces a production build', () => {
    const saved = process.env.NODE_ENV;
    afterEach(() => { process.env.NODE_ENV = saved; });
    const setup = async (name: string) => {
        const root = files(name, { 'app/views/Home.tsx': page('<p/>') });
        const options = { tailwind: false, watch: false, pagesDir: rel(path.join(root, 'app/views')), outDir: out(`${name}/o`) } as const;
        await react({ ...options, pagesDir: 'views' }).onBuild!({ ...buildCtx(root), rootDir: cwd });
        return { root, options, manifest: () => JSON.parse(fs.readFileSync(path.join(root, 'o-server/manifest.json'), 'utf8')) };
    };

    it('a dev boot writes to its own folders', async () => {
        const p = await setup('mode-dev');
        const before = p.manifest();
        expect(before.mode).toBe('production');
        delete process.env.NODE_ENV;
        const log = spyLog();
        await react(p.options).onInit!(initCtx(log));
        expect(p.manifest()).toEqual(before);
        expect(fs.existsSync(path.join(p.root, 'o', before.entry))).toBe(true);
        expect(JSON.parse(fs.readFileSync(path.join(p.root, 'o-server-dev/manifest.json'), 'utf8')).mode).toBe('development');
        expect(messages(log.Warn)).toContain('NODE_ENV is not set');
    });

    it.each(['staging', 'prod'])('NODE_ENV=%s serves the production build', async (env) => {
        const p = await setup(`mode-${env}`);
        process.env.NODE_ENV = env;
        await react(p.options).onInit!(initCtx());
        expect(fs.existsSync(path.join(p.root, 'o-dev'))).toBe(false);
    });
});

describe('server code', () => {
    it('warns with the import chain when it reaches the browser bundle, or fails on request', async () => {
        const root = files('leak', {
            'app/repos/user.ts': `export const url = 'postgres://secret'; export type User = { id: string };`,
            'app/views/Leaky.tsx': page('<p>{label()}</p>', `import { label } from './label';`),
            'app/views/label.ts': `import { url } from '../repos/user'; export const label = () => url.length + url;`,
            'app/views/Typed.tsx': page('<p/>', `import type { User } from '../repos/user'; export type X = User;`),
        });
        const log = spyLog();
        await react({ outDir: 'o' }).onBuild!(buildCtx(root, log));
        expect(messages(log.Warn)).toMatch(/views\/Leaky\.tsx -> .*views\/label\.ts -> .*repos\/user\.ts/);
        await expect(react({ outDir: 'o', serverOnly: 'error' }).onBuild!(buildCtx(root))).rejects.toThrow(/server file/);
        fs.rmSync(path.join(root, 'app/views/Leaky.tsx'));
        await expect(react({ outDir: 'o', serverOnly: 'error' }).onBuild!(buildCtx(root))).resolves.toBeUndefined();
    });

    it("serverOnly: 'error' stops before anything is written to the public folder", async () => {
        const root = files('leak-write', {
            'app/repos/user.ts': `export const url = 'postgres://secret';`,
            'app/views/Leaky.tsx': page('<p>{url}</p>', `import { url } from '../repos/user';`),
        });
        await expect(react({ outDir: 'o', serverOnly: 'error' }).onBuild!(buildCtx(root))).rejects.toThrow(/server file/);
        expect(fs.existsSync(path.join(root, 'o'))).toBe(false);
    });

    it("serverOnly: 'error' also finds server code through linked folders", async () => {
        // 1. `views` is a link, and the page reaches the app's repos through its real path or an alias-like path.
        const root = files('leak-link', {
            'app/repos/user.ts': `export const url = 'postgres://secret';`,
            'shared/deep/views/Leaky.tsx': page('<p>{url}</p>', `import { url } from '../../../app/repos/user';`),
            // 2. Next to the real folder: `../repos` as the page's author reads it.
            'shared/deep/repos/b.ts': `export const url = 'postgres://secret';`,
            'shared/deep/views2/Leaky.tsx': page('<p>{url}</p>', `import { url } from '../repos/b';`),
            // 3. The server folder is the link.
            'app/plain/Leaky.tsx': page('<p>{url}</p>', `import { url } from '../db/c';`),
            'shared/store/c.ts': `export const url = 'postgres://secret';`,
            'app/plain/ok/Fine.tsx': page('<p/>'),
        });
        const links = [['shared/deep/views', 'app/views'], ['shared/deep/views2', 'app/views2'], ['shared/store', 'app/db']];
        for (const [to, link] of links) fs.symlinkSync(path.join(root, to), path.join(root, link), 'junction');
        try {
            for (const pagesDir of ['views', 'views2', 'plain']) {
                await expect(react({ pagesDir, outDir: 'o', serverOnly: 'error' }).onBuild!(buildCtx(root))).rejects.toThrow(/server file/);
            }
            await expect(react({ pagesDir: 'plain/ok', outDir: 'o', serverOnly: 'error' }).onBuild!(buildCtx(root))).resolves.toBeUndefined();
        } finally {
            for (const [, link] of links) fs.unlinkSync(path.join(root, link));
        }
    });

    it('refuses a serverOutDir inside the public outDir; styles from server folders are fine', async () => {
        expect(() => react({ outDir: 'o', serverOutDir: 'o/server' })).toThrow(/served publicly/);
        const root = files('leak-css', {
            'app/extensions/w.css': '.w{top:0}',
            'app/views/Home.tsx': page('<p/>', `import '../extensions/w.css';`),
        });
        await expect(react({ outDir: 'o', serverOnly: 'error' }).onBuild!(buildCtx(root))).resolves.toBeUndefined();
    });

    it('reports a server bundle inside public/, and serverOutDir moves it', async () => {
        const root = files('pub', { 'app/views/Home.tsx': page('<p/>') });
        const log = spyLog();
        await react({ outDir: 'public/react' }).onBuild!(buildCtx(root, log));
        expect(messages(log.Error)).toContain('serverOutDir');
        const quiet = spyLog();
        await react({ outDir: 'public/react', serverOutDir: '.kusto/s' }).onBuild!(buildCtx(root, quiet));
        expect(quiet.Error).not.toHaveBeenCalled();
        expect(fs.existsSync(path.join(root, '.kusto/s/server.cjs'))).toBe(true);
    });
});
