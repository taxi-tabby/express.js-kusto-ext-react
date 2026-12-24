import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'events';
import { DevReloadHub, watchSources, formatBuildError } from '../src/devReload';
import { react } from '../src/reactExtension';
import { contentHash, readManifest, removeStaleFiles, writeManifest, HASHED_ASSET } from '../src/manifest';

const noopLog = { Info: () => {}, Warn: () => {}, Error: () => {}, Debug: () => {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Wait for something a file event starts: how long that takes depends on the machine. */
const until = async (done: () => boolean, ms = 25_000): Promise<void> => {
    for (const end = Date.now() + ms; !done() && Date.now() < end; ) await sleep(20);
};

function fakeStream() {
    const req: any = Object.assign(new EventEmitter(), { method: 'GET' });
    const chunks: string[] = [];
    const res: any = {
        status: jest.fn(() => res),
        setHeader: jest.fn(),
        flushHeaders: jest.fn(),
        write: jest.fn((c: string) => chunks.push(c)),
        end: jest.fn(),
    };
    return { req, res, chunks, text: () => chunks.join('') };
}

describe('DevReloadHub', () => {
    it('streams reload / build-error / build-ok events as SSE', () => {
        const hub = new DevReloadHub();
        const s = fakeStream();
        hub.handler(s.req, s.res, jest.fn());
        expect(s.res.setHeader).toHaveBeenCalledWith('Content-Type', 'text/event-stream; charset=utf-8');
        hub.buildFailed('src/a.tsx:1:2\n  oops');
        hub.buildSucceeded();
        expect(s.text()).toContain('event: build-error\ndata: src/a.tsx:1:2\ndata:   oops\n\n');
        expect(s.text()).toContain('event: build-ok\n');
        expect(s.text()).toContain('event: reload\n');
        hub.close();
    });

    it('a client connecting while the build is broken sees the error at once', () => {
        const hub = new DevReloadHub();
        hub.buildFailed('broken');
        const s = fakeStream();
        hub.handler(s.req, s.res, jest.fn());
        expect(s.text()).toContain('event: build-error\ndata: broken');
        hub.close();
    });

    it('stops writing to a client after it disconnects, and ignores non-GET', () => {
        const hub = new DevReloadHub();
        const s = fakeStream();
        hub.handler(s.req, s.res, jest.fn());
        s.req.emit('close');
        const before = s.res.write.mock.calls.length;
        hub.buildSucceeded();
        expect(s.res.write.mock.calls.length).toBe(before);
        const next = jest.fn();
        hub.handler(Object.assign(new EventEmitter(), { method: 'POST' }) as any, s.res, next);
        expect(next).toHaveBeenCalled();
        hub.close();
    });
});

describe('watchSources', () => {
    const DIR = path.join(__dirname, '.tmp-watch');
    beforeAll(() => fs.mkdirSync(DIR, { recursive: true }));
    afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

    it('collapses a burst of changes into one rebuild and ignores editor noise', async () => {
        const onChange = jest.fn(async () => undefined);
        const stop = watchSources({ dirs: [DIR], onChange, log: noopLog, debounceMs: 600 });
        try {
            await sleep(50);
            fs.writeFileSync(path.join(DIR, 'A.tsx'), '1');
            fs.writeFileSync(path.join(DIR, 'B.tsx'), '2');
            fs.writeFileSync(path.join(DIR, 'A.tsx'), '3');
            await until(() => onChange.mock.calls.length > 0);
            fs.writeFileSync(path.join(DIR, '.A.tsx.swp'), 'x');
            await sleep(1200);
            expect(onChange).toHaveBeenCalledTimes(1);
        } finally {
            stop();
        }
    });

    it('never runs rebuilds concurrently; a change during a rebuild queues exactly one more', async () => {
        let active = 0;
        let maxActive = 0;
        let finish = (): void => undefined;
        const gate = new Promise<void>((r) => (finish = r));
        const onChange = jest.fn(async () => {
            active++;
            maxActive = Math.max(maxActive, active);
            await gate; // the first rebuild runs until the test has made its other changes
            active--;
        });
        const stop = watchSources({ dirs: [DIR], onChange, log: noopLog, debounceMs: 20 });
        try {
            await sleep(50);
            fs.writeFileSync(path.join(DIR, 'C.tsx'), '1');
            await until(() => onChange.mock.calls.length > 0);
            fs.writeFileSync(path.join(DIR, 'C.tsx'), '2');
            await sleep(40);
            fs.writeFileSync(path.join(DIR, 'C.tsx'), '3');
            await sleep(400);
            finish();
            await until(() => onChange.mock.calls.length > 1);
            await sleep(300);
            expect(maxActive).toBe(1);
            expect(onChange).toHaveBeenCalledTimes(2);
        } finally {
            stop();
        }
    });
});

describe('watchSources filter', () => {
    const DIR = path.join(__dirname, '.tmp-watch-filter');
    beforeAll(() => fs.mkdirSync(path.join(DIR, 'nested'), { recursive: true }));
    afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

    it('rebuilds only for paths the filter accepts (absolute paths, nested dirs included)', async () => {
        const seen: string[] = [];
        const onChange = jest.fn(async () => undefined);
        const stop = watchSources({
            dirs: [DIR, path.join(DIR, 'nested')], // nested dir is covered by the parent watcher
            onChange,
            log: noopLog,
            debounceMs: 40,
            filter: (p) => {
                seen.push(p);
                return p.endsWith('Used.tsx');
            },
        });
        try {
            await sleep(50);
            fs.writeFileSync(path.join(DIR, 'route.ts'), 'server only');
            await until(() => seen.length > 0);
            await sleep(250);
            expect(onChange).not.toHaveBeenCalled();
            fs.writeFileSync(path.join(DIR, 'nested', 'Used.tsx'), 'imported by a page');
            await until(() => onChange.mock.calls.length > 0);
            expect(onChange).toHaveBeenCalled();
            expect(seen.every((p) => path.isAbsolute(p))).toBe(true);
        } finally {
            stop();
        }
    });
});

describe('buildAssets: Tailwind failure on a dev rebuild', () => {
    it('keeps the previous build (throws in keep mode) instead of reloading pages unstyled', async () => {
        jest.resetModules();
        jest.doMock('../src/tailwind', () => ({ compileCss: async () => { throw new Error('bad @apply'); } }));
        const { buildAssets } = require('../src/pipeline');
        const TMP = path.join(__dirname, '.tmp-tw-keep');
        fs.rmSync(TMP, { recursive: true, force: true });
        const clientDir = path.join(TMP, 'client');
        const serverFile = path.join(TMP, 'server', 'server.js');
        fs.mkdirSync(clientDir, { recursive: true });
        fs.writeFileSync(path.join(clientDir, 'styles-PREVPREV.css'), '/* previous */');
        const base = {
            pagesDir: path.join(__dirname, 'fixtures', 'pages-nav'),
            clientDir,
            serverFile,
            cssEntry: path.join(TMP, 'app.css'),
            publicPath: '/r',
            production: false,
            splitting: true,
            log: noopLog,
        };
        try {
            await expect(buildAssets({ ...base, onClientError: 'keep' })).rejects.toThrow('bad @apply');
            expect(fs.existsSync(path.join(clientDir, 'styles-PREVPREV.css'))).toBe(true);
            // A first (boot) build still comes up, just without Tailwind.
            const manifest = await buildAssets({ ...base, onClientError: 'drop' });
            expect(manifest.css.some((c: string) => /^styles-/.test(c))).toBe(false);
        } finally {
            jest.dontMock('../src/tailwind');
            fs.rmSync(TMP, { recursive: true, force: true });
        }
    }, 60_000);
});

describe('formatBuildError', () => {
    it('formats esbuild errors with file:line:column and the source line', () => {
        const msg = formatBuildError({
            errors: [{ text: 'Expected ";"', location: { file: 'views/Home.tsx', line: 3, column: 4, lineText: 'let x = = 1' } }],
        });
        expect(msg).toBe('views/Home.tsx:3:5\n  Expected ";"\n\n    let x = = 1');
        expect(formatBuildError(new Error('plain'))).toBe('plain');
    });
});

describe('manifest helpers', () => {
    const DIR = path.join(__dirname, '.tmp-manifest');
    afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

    it('contentHash is stable, 8 chars, and matches the hashed-asset pattern', () => {
        expect(contentHash('a')).toBe(contentHash('a'));
        expect(contentHash('a')).not.toBe(contentHash('b'));
        expect(contentHash('a')).toMatch(/^[A-Z2-7]{8}$/);
        expect(HASHED_ASSET.test(`styles-${contentHash('a')}.css`)).toBe(true);
        expect(HASHED_ASSET.test('client.js')).toBe(false);
    });

    it('round-trips a manifest and rejects malformed ones', () => {
        const file = path.join(DIR, 'manifest.json');
        const m = { version: 1 as const, build: 'B', entry: 'client-AAAAAAAA.js', entryImports: [], css: [], pages: { Home: { js: ['x'], css: [] } } };
        writeManifest(file, m);
        expect(readManifest(file)).toEqual(m);
        fs.writeFileSync(file, '{"version":2}');
        expect(readManifest(file)).toBeNull();
        fs.writeFileSync(file, 'not json');
        expect(readManifest(file)).toBeNull();
        expect(readManifest(path.join(DIR, 'missing.json'))).toBeNull();
    });

    it('removeStaleFiles only deletes owned files that are not kept', () => {
        fs.mkdirSync(path.join(DIR, 'out', 'chunks'), { recursive: true });
        for (const f of ['keep.js', 'old.js', 'chunks/old.js', 'user.txt']) fs.writeFileSync(path.join(DIR, 'out', f), 'x');
        removeStaleFiles(path.join(DIR, 'out'), new Set(['keep.js']), (rel) => rel.endsWith('.js'));
        expect(fs.existsSync(path.join(DIR, 'out', 'keep.js'))).toBe(true);
        expect(fs.existsSync(path.join(DIR, 'out', 'old.js'))).toBe(false);
        expect(fs.existsSync(path.join(DIR, 'out', 'chunks', 'old.js'))).toBe(false);
        expect(fs.existsSync(path.join(DIR, 'out', 'user.txt'))).toBe(true);
    });
});

describe('react() dev: watch + live reload (integration)', () => {
    const cwd = process.cwd();
    const PAGES = path.join(__dirname, '.tmp-dev-pages');
    const OUT_REL = 'test/.tmp-dev-out';
    let ext: ReturnType<typeof react> | null = null;
    afterAll(() => {
        ext?.close();
        fs.rmSync(PAGES, { recursive: true, force: true });
        fs.rmSync(path.resolve(cwd, OUT_REL + '-dev'), { recursive: true, force: true });
        fs.rmSync(path.resolve(cwd, 'test', '.tmp-dev-out-server-dev'), { recursive: true, force: true });
    });

    it('mounts the event stream, rebuilds on save, and tells open pages to reload (or shows the error)', async () => {
        fs.mkdirSync(PAGES, { recursive: true });
        fs.writeFileSync(path.join(PAGES, 'Home.tsx'), 'export default function Home() { return <p>v1</p>; }\n');
        ext = react({ tailwind: false, pagesDir: path.relative(path.resolve(cwd, 'src', 'app'), PAGES), outDir: OUT_REL, mountPath: '/r' });
        const useMock = jest.fn();
        await ext!.onInit!({ app: { use: useMock }, config: {}, registerMiddleware: () => {}, log: noopLog } as any);
        const events = useMock.mock.calls.find((c) => c[0] === '/r/__kusto_dev/events');
        expect(events).toBeDefined();

        const s = fakeStream();
        events![1](s.req, s.res, jest.fn());
        const manifestFile = path.resolve(cwd, 'test', '.tmp-dev-out-server-dev', 'manifest.json');
        const first = readManifest(manifestFile)!.entry;

        fs.writeFileSync(path.join(PAGES, 'Home.tsx'), 'export default function Home() { return <p>v2</p>; }\n');
        await until(() => s.text().includes('event: reload'));
        expect(s.text()).toContain('event: reload');
        const m = readManifest(manifestFile)!;
        const homeChunk = fs.readFileSync(path.resolve(cwd, OUT_REL + '-dev', m.pages.Home.js[0]), 'utf-8');
        expect(homeChunk).toContain('v2');

        fs.writeFileSync(path.join(PAGES, 'Home.tsx'), 'export default function Home() { return <p>v3</p> }}}\n');
        await until(() => s.text().includes('event: build-error'));
        expect(s.text()).toContain('event: build-error');
        expect(s.text()).toContain('Home.tsx');
        // The previous good build keeps being served.
        expect(readManifest(manifestFile)!.entry).toBe(m.entry);
        expect(first).toMatch(/^client-/);
    });
});
