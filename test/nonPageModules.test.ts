import * as fs from 'fs';
import * as path from 'path';
import { buildClientBundle, discoverPages, generateEntrySource, generateRegistrySource, pagesWithDefaultExport } from '../src/bundler';
import { buildServerBundle, generateServerEntrySource } from '../src/serverBundle';

/**
 * A shared helper module (named exports only, no default export) co-located under the
 * pages directory must NOT break the client or server bundle build. A "page" is a module
 * with a default export; a named-export-only module is a helper and is simply not
 * registered as a page. Regression test for the "page X was not found in the server
 * bundle" symptom that a co-located `views/shared/ui.ts` used to cause by hard-failing
 * the whole esbuild bundle (leaving a stale bundle on disk).
 */
const FIXTURES = path.join(__dirname, 'fixtures', 'pages-with-helper');
const TMP = path.join(__dirname, '.tmp-nonpage');

describe('non-page helper modules under the pages dir', () => {
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    it('discoverPages still enumerates every candidate file (permissive discovery)', () => {
        const keys = discoverPages(FIXTURES).map((p) => p.key).sort();
        expect(keys).toEqual(['Home', 'admin/Login', 'shared/ui']);
    });

    it('builds the SERVER bundle without throwing even though shared/ui.ts has no default export', async () => {
        const outFile = path.join(TMP, 'server.cjs');
        await expect(
            buildServerBundle({ pagesDir: FIXTURES, outFile, production: false }),
        ).resolves.toBeDefined();
        expect(fs.existsSync(outFile)).toBe(true);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(outFile);

        // A real nested page (default export) renders — it even consumes the named export
        // from the helper it imports.
        const html = mod.renderPage('admin/Login', { error: 'bad' }, '/admin/login');
        expect(typeof html).toBe('string');
        expect(html).toContain('Login');

        // The helper is NOT a page: looking it up throws the ordinary not-found error
        // (it was never registered), rather than the build having crashed.
        expect(() => mod.renderPage('shared/ui', {}, '/')).toThrow(/shared\/ui/);
    });

    it('builds the CLIENT bundle without throwing and includes the real pages', async () => {
        const outDir = path.join(TMP, 'client');
        const { pages, entry, pageAssets } = await buildClientBundle({ pagesDir: FIXTURES, outDir, production: false });
        expect(pages.map((p) => p.key)).toContain('admin/Login');
        expect(fs.existsSync(path.join(outDir, entry))).toBe(true);
        expect(pageAssets['admin/Login']).toBeDefined();
    });

    it('helpers are not client entry points: no loader, no chunk of their own, bundled into the page that uses them', async () => {
        const outDir = path.join(TMP, 'client-entries');
        const { pages, pageAssets, files } = await buildClientBundle({ pagesDir: FIXTURES, outDir, production: false });
        expect(pages.map((p) => p.key).sort()).toEqual(['Home', 'admin/Login']);
        expect(pageAssets['shared/ui']).toBeUndefined();
        // admin/Login imports shared/ui: it ships inside Login's chunk, not as a separate file.
        expect(files.some((f) => /^chunks\/ui-/.test(f))).toBe(false);
        const loginChunk = fs.readFileSync(path.join(outDir, pageAssets['admin/Login'].js[0]), 'utf8');
        expect(loginChunk).toContain('shared/ui.ts'); // dev builds keep the source path comment
    });

    it('pagesWithDefaultExport keeps every module when the scan cannot parse a file', async () => {
        const dir = path.join(TMP, 'broken');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'Page.tsx'), 'export default function Page() { return <div/>; }');
        fs.writeFileSync(path.join(dir, 'Broken.tsx'), 'export default function ( {');
        const kept = await pagesWithDefaultExport(dir, discoverPages(dir));
        expect(kept.map((p) => p.key).sort()).toEqual(['Broken', 'Page']);
    });

    it('the client registers a loader for every discovered module, the server the same registry prelude', () => {
        const pages = discoverPages(FIXTURES);
        const client = generateEntrySource(pages, '/runtime.js');
        for (const p of pages) expect(client).toContain(`__KUSTO_LOADERS[${JSON.stringify(p.key)}]`);
        // The server builds its registry from the shared prelude, so which modules count as pages
        // is decided in one place; the client runtime applies the same rule (default export) on load.
        expect(generateServerEntrySource(pages)).toContain(generateRegistrySource(pages));
    });

    it('client builds never leak a bare `process` to the browser (dev or production)', async () => {
        for (const production of [false, true]) {
            const outDir = path.join(TMP, production ? 'client-prod' : 'client-dev');
            const r = await buildClientBundle({ pagesDir: FIXTURES, outDir, production });
            for (const f of r.files.filter((x) => x.endsWith('.js'))) {
                expect(fs.readFileSync(path.join(outDir, f), 'utf-8')).not.toMatch(/\bprocess\.env\b/);
            }
        }
    });

    it('a page whose key collides with an Object.prototype member (e.g. "__proto__") still registers and renders', async () => {
        // Page keys come from filenames; a null-prototype registry keeps such keys as plain data
        // rather than prototype setters / inherited accessors.
        const protoDir = path.join(TMP, 'proto-pages');
        fs.mkdirSync(protoDir, { recursive: true });
        fs.writeFileSync(path.join(protoDir, 'Home.tsx'), 'export default function Home() { return <p>home</p>; }\n');
        fs.writeFileSync(path.join(protoDir, '__proto__.tsx'), 'export default function Proto() { return <p>proto-page</p>; }\n');

        const outFile = path.join(TMP, 'proto-server.cjs');
        await buildServerBundle({ pagesDir: protoDir, outFile, production: false });
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(outFile);
        expect(mod.renderPage('__proto__', {}, '/')).toContain('proto-page');
        expect(mod.renderPage('Home', {}, '/')).toContain('home');
        // A never-registered colliding key must still be a clean not-found, not an inherited value.
        expect(() => mod.renderPage('constructor', {}, '/')).toThrow(/constructor/);
    });
});
