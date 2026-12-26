import * as fs from 'fs';
import * as path from 'path';
import { PassThrough } from 'stream';
import { text } from 'stream/consumers';
import { generateServerEntrySource, buildServerBundle } from '../src/serverBundle';

const FIXTURES = path.join(__dirname, 'fixtures', 'pages');
const TMP = path.join(__dirname, '.tmp-server');

describe('generateServerEntrySource', () => {
    it('loads every page on demand and exports renderPage using StaticRouter + renderToString', () => {
        const src = generateServerEntrySource([
            { key: 'Home', importPath: './Home' },
            { key: 'admin/Dashboard', importPath: './admin/Dashboard' },
        ]);
        // No page is imported up front: one that fails to load must not take the others down.
        expect(src).not.toContain('from "./Home"');
        expect(src).toContain('__KUSTO_PAGES["Home"] = function () { return require("./Home"); };');
        expect(src).toContain('__KUSTO_PAGES["admin/Dashboard"] = function () { return require("./admin/Dashboard"); };');
        expect(src).toContain('renderToString');
        expect(src).toContain('StaticRouter');
        // renderPage must be an export of the module.
        expect(src).toMatch(/export\s+function\s+renderPage/);
    });

    it('resolves StaticRouter defensively across react-router v6/v7 (no hard import of react-router-dom/server)', () => {
        const src = generateServerEntrySource([{ key: 'Home', importPath: './Home' }]);
        // react-router v7 dropped the react-router-dom/server subpath; a static top-level
        // import of it throws ERR_PACKAGE_PATH_NOT_EXPORTED at module load under v7.
        expect(src).not.toMatch(/import\s*\{[^}]*StaticRouter[^}]*\}\s*from\s*['"]react-router-dom\/server['"]/);
        // It must consult react-router (v7) and react-router-dom/server (v6) at runtime.
        expect(src).toContain("require('react-router')");
        expect(src).toContain("require('react-router-dom/server')");
    });
});

describe('buildServerBundle (esbuild smoke)', () => {
    const outFile = path.join(TMP, 'server.cjs');
    afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

    it('bundles the fixture pages into a requirable CJS module exporting renderPage', async () => {
        const { pages, outFile: written } = await buildServerBundle({
            pagesDir: FIXTURES,
            outFile,
            production: false,
        });
        expect(pages.map((p) => p.key).sort()).toEqual(['Home', 'admin/Dashboard']);
        expect(fs.existsSync(written)).toBe(true);

        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(written);
        expect(typeof mod.renderPage).toBe('function');

        const html = mod.renderPage('Home', { name: 'kusto' }, '/');
        expect(typeof html).toBe('string');
        expect(html).toContain('Hello');
        expect(html).toContain('kusto');
    });

    it('streamPage renders the same as renderPage, with the app and the layouts', async () => {
        const root = fs.mkdtempSync(path.join(__dirname, '.tmp-stream-'));
        try {
            const pagesDir = path.join(root, 'views');
            fs.mkdirSync(pagesDir);
            fs.writeFileSync(path.join(root, 'app.tsx'), `export default ({ page, children }) => <div id={page}>{children}</div>;`);
            fs.writeFileSync(
                path.join(pagesDir, 'Home.tsx'),
                `import { useLocation } from 'react-router-dom';
                import { publicEnv } from '@expressjs-kusto/react/client';
                const Layout = ({ children, pageProps }) => <main title={pageProps.name}>{children}</main>;
                export default function Home({ name }) { return <p>{name} at {useLocation().pathname} in {publicEnv('PLACE')}</p>; }
                Home.layout = Layout;`,
            );
            const { outFile: written } = await buildServerBundle({ pagesDir, outFile: path.join(root, 'server.cjs'), production: false, appFile: path.join(root, 'app.tsx') });
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { renderPage, streamPage } = require(written);
            const out = new PassThrough();
            const stream = streamPage('Home', { name: 'kusto' }, '/here', { PLACE: 'Seoul' }, { onAllReady: () => stream.pipe(out) });
            const html = await text(out);
            expect(html).toBe(renderPage('Home', { name: 'kusto' }, '/here', { PLACE: 'Seoul' }));
            expect(html.replace(/<!-- -->/g, '')).toBe('<div id="Home"><main title="kusto"><p>kusto at /here in Seoul</p></main></div>');
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    it('renderPage and streamPage throw for an unknown page name', async () => {
        const { outFile: written } = await buildServerBundle({
            pagesDir: FIXTURES,
            outFile: path.join(TMP, 'server2.cjs'),
            production: false,
        });
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(written);
        expect(() => mod.renderPage('DoesNotExist', {}, '/')).toThrow(/DoesNotExist/);
        expect(() => mod.streamPage('DoesNotExist', {}, '/', {}, {})).toThrow(/DoesNotExist/);
    });
});
