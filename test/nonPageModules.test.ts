import * as fs from 'fs';
import * as path from 'path';
import { buildClientBundle, discoverPages, generateEntrySource, generateRegistrySource } from '../src/bundler';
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
        const outFile = path.join(TMP, 'client.js');
        const { pages } = await buildClientBundle({ pagesDir: FIXTURES, outFile, production: false });
        expect(pages.map((p) => p.key)).toContain('admin/Login');
        expect(fs.existsSync(outFile)).toBe(true);
        const content = fs.readFileSync(outFile, 'utf-8');
        expect(content.length).toBeGreaterThan(1000);
        expect(content).toContain('__KUSTO_PAGE__');
    });

    it('the client and server entries embed the identical registry prelude (no drift)', () => {
        const pages = discoverPages(FIXTURES);
        const shared = generateRegistrySource(pages);
        // Both entries build their registry from the same generated snippet, so the client and
        // server can never disagree about which modules are pages.
        expect(generateEntrySource(pages)).toContain(shared);
        expect(generateServerEntrySource(pages)).toContain(shared);
    });

    it('the dev warning fires (naming the skipped helper) and is gated so no `process` leaks to the browser', async () => {
        // Dev build: `process.env.NODE_ENV` is define-folded (never a bare `process` in the browser
        // bundle) and the skip warning survives, naming the helper.
        const dev = path.join(TMP, 'client.dev.js');
        await buildClientBundle({ pagesDir: FIXTURES, outFile: dev, production: false });
        const devJs = fs.readFileSync(dev, 'utf-8');
        expect(devJs).not.toContain('process.env');
        expect(devJs).toContain('console.warn');
        expect(devJs).toContain('shared/ui');

        // Production build: the whole gated warning is dead-code-eliminated — no `console.warn`,
        // and still no bare `process` reference that would throw in the browser.
        const prod = path.join(TMP, 'client.prod.js');
        await buildClientBundle({ pagesDir: FIXTURES, outFile: prod, production: true });
        const prodJs = fs.readFileSync(prod, 'utf-8');
        expect(prodJs).not.toContain('process.env');
        expect(prodJs).not.toContain('console.warn');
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
