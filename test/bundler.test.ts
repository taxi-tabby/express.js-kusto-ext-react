import * as fs from 'fs';
import * as path from 'path';
import { discoverPages, generateEntrySource, buildClientBundle, isClientOutput } from '../src/bundler';

const FIXTURES = path.join(__dirname, 'fixtures', 'pages');
const TMP = path.join(__dirname, '.tmp');

describe('discoverPages', () => {
    it('finds top-level and nested pages with correct keys/importPaths (filename order)', () => {
        const pages = discoverPages(FIXTURES);
        const keys = pages.map((p) => p.key);
        expect(keys).toContain('Home');
        expect(keys).toContain('admin/Dashboard');
        const home = pages.find((p) => p.key === 'Home')!;
        expect(home.importPath).toBe('./Home');
        const dash = pages.find((p) => p.key === 'admin/Dashboard')!;
        expect(dash.importPath).toBe('./admin/Dashboard');
    });

    it('returns [] for a missing directory', () => {
        expect(discoverPages(path.join(FIXTURES, 'nope'))).toEqual([]);
    });
});

describe('generateEntrySource', () => {
    const src = generateEntrySource(
        [
            { key: 'Home', importPath: './Home' },
            { key: 'admin/Dashboard', importPath: './admin/Dashboard' },
        ],
        '/abs/runtime.js',
    );

    it('registers one lazy loader per page (each page becomes its own chunk)', () => {
        expect(src).toContain('__KUSTO_LOADERS["Home"] = function () { return import("./Home"); };');
        expect(src).toContain('__KUSTO_LOADERS["admin/Dashboard"] = function () { return import("./admin/Dashboard"); };');
        // Null prototype: a page file named __proto__ stays a plain key.
        expect(src).toContain('var __KUSTO_LOADERS = Object.create(null);');
    });

    it('hands the loaders to the runtime boot', () => {
        expect(src).toContain('import { boot } from "/abs/runtime.js";');
        expect(src).toContain('boot({ loaders: __KUSTO_LOADERS });');
    });

    it('defaults to this package\'s own runtime module', () => {
        expect(generateEntrySource([])).toMatch(/import \{ boot \} from ".*runtime\.(ts|js)";/);
    });
});

describe('buildClientBundle (esbuild)', () => {
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    it('emits a content-hashed ESM entry and one chunk per page, with the page → chunks map', async () => {
        const outDir = path.join(TMP, 'split');
        const r = await buildClientBundle({ pagesDir: FIXTURES, outDir, production: false, publicPath: '/r' });
        expect(r.pages.map((p) => p.key).sort()).toEqual(['Home', 'admin/Dashboard']);
        expect(r.entry).toMatch(/^client-[A-Z0-9]{8}\.js$/);
        expect(Object.keys(r.pageAssets).sort()).toEqual(['Home', 'admin/Dashboard']);
        expect(r.pageAssets.Home.js[0]).toMatch(/^chunks\/Home-[A-Z0-9]{8}\.js$/);
        for (const file of [r.entry, ...r.entryImports, ...r.pageAssets.Home.js]) {
            expect(fs.existsSync(path.join(outDir, file))).toBe(true);
        }
        // Page code lives in its chunk, not the entry.
        const entry = fs.readFileSync(path.join(outDir, r.entry), 'utf-8');
        expect(entry).not.toContain('Hello');
        expect(fs.readFileSync(path.join(outDir, r.pageAssets.Home.js[0]), 'utf-8')).toContain('Hello');
        // Chunks are imported through the public path.
        expect(entry).toContain('"/r/chunks/');
    });

    it('keeps a single React copy shared by the runtime and every page chunk', async () => {
        const outDir = path.join(TMP, 'dedupe');
        const r = await buildClientBundle({ pagesDir: FIXTURES, outDir, production: false });
        const all = r.files.filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(outDir, f), 'utf-8')).join('\n');
        expect(all.match(/react\.development\.js/g)?.length ?? 0).toBeGreaterThan(0);
        // One module definition of React's core (react-dom has its own ReactVersion, so count the CJS wrapper).
        expect(all.match(/"[^"]*node_modules\/react\/cjs\/react\.development\.js"\(exports, module\)/g)?.length).toBe(1);
    });

    it('inlines all pages into the entry when splitting is off', async () => {
        const outDir = path.join(TMP, 'nosplit');
        const r = await buildClientBundle({ pagesDir: FIXTURES, outDir, production: true, splitting: false });
        expect(r.pageAssets).toEqual({});
        expect(r.files.some((f) => f.startsWith('chunks/'))).toBe(false);
        expect(fs.readFileSync(path.join(outDir, r.entry), 'utf-8')).toContain('Hello');
    });

    it('production output is minified, has no sourcemaps and no process.env', async () => {
        const outDir = path.join(TMP, 'prod');
        const r = await buildClientBundle({ pagesDir: FIXTURES, outDir, production: true });
        expect(r.files.some((f) => f.endsWith('.map'))).toBe(false);
        const entry = fs.readFileSync(path.join(outDir, r.entry), 'utf-8');
        expect(entry).not.toContain('process.env');
        expect(entry.split('\n').length).toBeLessThan(50);
    });

    it('resolves @expressjs-kusto/react/client for pages and emits imported assets and CSS', async () => {
        const outDir = path.join(TMP, 'nav');
        const r = await buildClientBundle({ pagesDir: path.join(__dirname, 'fixtures', 'pages-nav'), outDir, production: false, publicPath: '/r' });
        const home = r.pageAssets.Home;
        expect(home.css).toHaveLength(1);
        expect(fs.readFileSync(path.join(outDir, home.css[0]), 'utf-8')).toContain('rebeccapurple');
        const svg = r.files.find((f) => /^assets\/logo-[A-Z0-9]{8}\.svg$/.test(f));
        expect(svg).toBeDefined();
        expect(fs.readFileSync(path.join(outDir, home.js[0]), 'utf-8')).toContain(`"/r/${svg}"`);
        // The hook's context is defined once (shared between runtime and page).
        const all = r.files.filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(outDir, f), 'utf-8')).join('\n');
        expect(all.match(/displayName = "KustoNavigation"/g)?.length).toBe(1);
    });
});

describe('isClientOutput', () => {
    it('matches only names the bundler generates', () => {
        expect(isClientOutput('client-AB12CD34.js')).toBe(true);
        expect(isClientOutput('client-AB12CD34.js.map')).toBe(true);
        expect(isClientOutput('chunks/Home-AB12CD34.js')).toBe(true);
        expect(isClientOutput('assets/logo-AB12CD34.svg')).toBe(true);
        expect(isClientOutput('robots.txt')).toBe(false);
        expect(isClientOutput('client.js')).toBe(false);
        expect(isClientOutput('styles-AB12CD34.css')).toBe(false);
        // User files that merely sit in assets/ or chunks/ are never treated as build output.
        expect(isClientOutput('assets/logo.png')).toBe(false);
        expect(isClientOutput('chunks/vendor.js')).toBe(false);
        expect(isClientOutput('assets/img/logo-AB12CD34.svg')).toBe(false);
    });
});
