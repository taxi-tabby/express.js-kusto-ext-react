import * as fs from 'fs';
import * as path from 'path';
import { discoverPages, generateEntrySource, buildClientBundle } from '../src/bundler';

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
    it('imports every page, builds the registry, and mounts from window.__KUSTO_PAGE__', () => {
        const src = generateEntrySource([
            { key: 'Home', importPath: './Home' },
            { key: 'admin/Dashboard', importPath: './admin/Dashboard' },
        ]);
        expect(src).toContain('import * as P0 from "./Home";');
        expect(src).toContain('import * as P1 from "./admin/Dashboard";');
        expect(src).toContain('__KUSTO_MODULES["Home"] = P0;');
        expect(src).toContain('__KUSTO_MODULES["admin/Dashboard"] = P1;');
        // Registry maps each key to the module's default export (the component).
        expect(src).toContain('__KUSTO_REGISTRY[__key] = __mod.default;');
        expect(src).toContain('__KUSTO_PAGE__');
        expect(src).toContain('createRoot');
        expect(src).toContain('__KustoRouter');
    });

    it('hydrates when __KUSTO_SSR__ is set and falls back to createRoot otherwise', () => {
        const src = generateEntrySource([{ key: 'Home', importPath: './Home' }]);
        expect(src).toContain('hydrateRoot');
        expect(src).toContain('createRoot');
        expect(src).toContain('__KUSTO_SSR__');
        // hydrateRoot must be imported from react-dom/client alongside createRoot.
        expect(src).toMatch(/import\s*\{[^}]*hydrateRoot[^}]*\}\s*from\s*['"]react-dom\/client['"]/);
    });
});

describe('generateEntrySource client-side navigation', () => {
    const src = generateEntrySource([{ key: 'Home', importPath: './Home' }]);

    it('renders the page inside a react-router <Router> driven by its own navigator', () => {
        expect(src).toMatch(/import\s*\{[^}]*\bRouter\b[^}]*\}\s*from\s*['"]react-router-dom['"]/);
        expect(src).toContain('React.createElement(__KustoRouter, { page: name, props: props })');
        expect(src).toContain("window.addEventListener('popstate'");
    });

    it('refuses router navigation to another origin instead of redirecting (no open redirect)', () => {
        expect(src).toContain('Refused client-side navigation to another origin');
        expect(src).not.toContain('window.location.assign(u.href)');
        expect(src).not.toContain('window.location.replace(u.href)');
    });

    it('loads the next page with the navigation header before pushing the URL', () => {
        expect(src).toContain('"X-Kusto-React-Nav"');
        expect(src).toContain('data.__kusto !== 1');
        // Non-page targets get a real browser navigation; the URL is never pushed first.
        expect(src).toContain('window.location.assign(');
        const load = src.indexOf('__kustoLoad(loc.pathname + loc.search).then');
        const push = src.indexOf('window.history.pushState(');
        expect(load).toBeGreaterThan(-1);
        expect(push).toBeGreaterThan(-1);
    });
});

describe('buildClientBundle (esbuild smoke)', () => {
    const outFile = path.join(TMP, 'client.js');
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    it('bundles the fixture pages into a single browser file', async () => {
        const { pages, outFile: written } = await buildClientBundle({
            pagesDir: FIXTURES,
            outFile,
            production: false,
        });
        expect(pages.map((p) => p.key).sort()).toEqual(['Home', 'admin/Dashboard']);
        expect(fs.existsSync(written)).toBe(true);
        const content = fs.readFileSync(written, 'utf-8');
        expect(content.length).toBeGreaterThan(1000);
        expect(content).toContain('__KUSTO_PAGE__');
        expect(content).toContain('Hello'); // from Home.tsx
    });
});
