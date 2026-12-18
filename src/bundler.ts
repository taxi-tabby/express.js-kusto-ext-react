import * as fs from 'fs';
import * as path from 'path';
import type { DiscoveredPage } from './types';
import { kustoResolvePlugin, ownModulePath } from './esbuildPlugin';

const PAGE_EXTENSIONS = ['.tsx', '.jsx', '.ts', '.js'];

/** Recursively discover page component files under `pagesDir` (filename order, nested keys joined by `/`). */
export function discoverPages(pagesDir: string): DiscoveredPage[] {
    if (!fs.existsSync(pagesDir)) return [];
    const out: DiscoveredPage[] = [];

    const walk = (dir: string, prefix: string): void => {
        const entries = fs
            .readdirSync(dir, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full, prefix ? `${prefix}/${entry.name}` : entry.name);
                continue;
            }
            if (entry.name.endsWith('.d.ts')) continue;
            const ext = path.extname(entry.name);
            if (!PAGE_EXTENSIONS.includes(ext)) continue;
            const base = entry.name.slice(0, -ext.length);
            if (base.endsWith('.test') || base.endsWith('.spec')) continue;
            const key = prefix ? `${prefix}/${base}` : base;
            out.push({ key, importPath: `./${key}` });
        }
    };

    walk(pagesDir, '');
    return out;
}

/**
 * Generate the shared prelude both entries embed: namespace-import every page and build
 * `__KUSTO_REGISTRY` (page key -> default-exported component). Kept in one place so the client
 * and server registries can never drift.
 *
 * - Namespace imports (`import * as P0`, not `import P0 from`): a module co-located under the
 *   pages dir with only named exports (a shared helper) must not break the whole bundle. A
 *   namespace import always resolves and `P.default` is undefined when there is no default
 *   export, whereas a default import makes esbuild hard-fail the ENTIRE build for such a module.
 * - A page is a module with a default export (its component); named-export-only modules are
 *   helpers and are skipped (and named once in dev) rather than registered.
 * - Null-prototype maps: page keys come from filenames, so a file named `__proto__` or
 *   `constructor` must not collide with `Object.prototype` (a `{}` literal would treat
 *   `"__proto__": P` as a prototype setter, and `{}[name]` could inherit a truthy member).
 */
export function generateRegistrySource(pages: DiscoveredPage[]): string {
    const imports = pages.map((p, i) => `import * as P${i} from ${JSON.stringify(p.importPath)};`).join('\n');
    const assigns = pages.map((p, i) => `__KUSTO_MODULES[${JSON.stringify(p.key)}] = P${i};`).join('\n');
    return `${imports}

var __KUSTO_MODULES = Object.create(null);
${assigns}
var __KUSTO_REGISTRY = Object.create(null);
var __KUSTO_SKIPPED = [];
for (var __key in __KUSTO_MODULES) {
  var __mod = __KUSTO_MODULES[__key];
  if (__mod && __mod.default) __KUSTO_REGISTRY[__key] = __mod.default;
  else __KUSTO_SKIPPED.push(__key);
}
if (__KUSTO_SKIPPED.length && process.env.NODE_ENV !== 'production') {
  console.warn('[kusto-react] Ignored ' + __KUSTO_SKIPPED.length + ' module(s) under the pages dir with no default export (treated as helpers, not pages): ' + __KUSTO_SKIPPED.join(', ') + '. If one should be a page, add a default export.');
}`;
}


export { NAV_HEADER } from './constants';

/** Static files pages may import; they are emitted as hashed files and imported as their URL. */
export const ASSET_LOADERS: Record<string, string> = {
    '.png': 'file',
    '.jpg': 'file',
    '.jpeg': 'file',
    '.gif': 'file',
    '.svg': 'file',
    '.webp': 'file',
    '.avif': 'file',
    '.ico': 'file',
    '.woff': 'file',
    '.woff2': 'file',
    '.ttf': 'file',
    '.otf': 'file',
};

/** Output names: the hash makes every file safe to cache forever (see the static handler). */
export const ASSET_NAMES = 'assets/[name]-[hash]';

/**
 * Generate the client entry: one lazy loader per page (each page becomes its own chunk), handed
 * to the runtime's `boot`. `runtimePath` is the absolute path of the runtime module.
 */
export function generateEntrySource(pages: DiscoveredPage[], runtimePath: string = ownModulePath('runtime')): string {
    const loaders = pages
        .map((p) => `__KUSTO_LOADERS[${JSON.stringify(p.key)}] = function () { return import(${JSON.stringify(p.importPath)}); };`)
        .join('\n');
    return `import { boot } from ${JSON.stringify(runtimePath)};

// Null prototype: page keys come from filenames, so "__proto__" or "constructor" are plain keys.
var __KUSTO_LOADERS = Object.create(null);
${loaders}

boot({ loaders: __KUSTO_LOADERS });
`;
}

export interface BuildClientOptions {
    /** Absolute path to the pages directory. */
    pagesDir: string;
    /** Absolute path of the directory to write the client assets to (served at `publicPath`). */
    outDir: string;
    /** URL the assets are served under, e.g. `/__kusto_react`. Used for imported static files. */
    publicPath?: string;
    /** Production mode (minify, no sourcemap). */
    production: boolean;
    /** Split each page into its own chunk, loaded on demand. Default: `true`. */
    splitting?: boolean;
}

export interface PageAssets {
    /** The page's chunk and the chunks it imports statically. */
    js: string[];
    /** CSS the page imports. */
    css: string[];
}

export interface BuildClientResult {
    pages: DiscoveredPage[];
    outDir: string;
    /** Entry module, relative to `outDir`. */
    entry: string;
    /** Chunks the entry imports statically. */
    entryImports: string[];
    /** CSS imported by the entry's static graph. */
    entryCss: string[];
    /** Per page key (only with `splitting`). */
    pageAssets: Record<string, PageAssets>;
    /** Every file this build wrote, relative to `outDir` (for stale-file cleanup). */
    files: string[];
    /** Absolute paths of the project's own source files in the bundle (not node_modules). */
    inputs: string[];
}

interface MetaOutput {
    entryPoint?: string;
    cssBundle?: string;
    imports: { path: string; kind: string; external?: boolean }[];
}

/**
 * Names this bundler generates in the client directory (safe to delete when stale). Only
 * content-hashed names: a user file that happens to sit in `assets/` is never touched.
 */
export function isClientOutput(rel: string): boolean {
    return /^(client|chunks\/[^/]+|assets\/[^/]+)-[A-Z0-9]{8}\.[A-Za-z0-9]+(\.map)?$/.test(rel);
}

/**
 * The discovered modules that can be pages: those with a default export (the component). The
 * pages dir usually also holds helpers (`api.ts`, `board-model.ts`, ...). Giving each of those
 * its own `import()` would make every one a split point, so esbuild would carve the shared code
 * into hundreds of tiny chunks and a single page would pull dozens of files. Helpers are instead
 * bundled into the chunks of the pages that use them. Uses a fast per-file esbuild pass (no
 * bundling); if that fails (e.g. a syntax error) every module is kept, so the real build reports
 * the error.
 */
export async function pagesWithDefaultExport(pagesDir: string, pages: DiscoveredPage[]): Promise<DiscoveredPage[]> {
    if (pages.length === 0) return pages;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    const fileOf = new Map<DiscoveredPage, string>();
    for (const p of pages) {
        const base = path.join(pagesDir, p.key);
        const file = PAGE_EXTENSIONS.map((ext) => base + ext).find((f) => fs.existsSync(f));
        if (file) fileOf.set(p, path.resolve(file));
    }
    try {
        const result = await esbuild.build({
            entryPoints: [...fileOf.values()],
            absWorkingDir: pagesDir,
            outdir: path.join(pagesDir, '__kusto_scan__'),
            write: false,
            bundle: false,
            format: 'esm',
            jsx: 'automatic',
            metafile: true,
            logLevel: 'silent',
        });
        const withDefault = new Set<string>();
        for (const out of Object.values(result.metafile.outputs as Record<string, { entryPoint?: string; exports?: string[] }>)) {
            if (out.entryPoint && out.exports?.includes('default')) withDefault.add(path.resolve(pagesDir, out.entryPoint));
        }
        return pages.filter((p) => {
            const file = fileOf.get(p);
            return !file || withDefault.has(file);
        });
    } catch {
        return pages;
    }
}

/** Bundle the client runtime + every page (code-split per page) as browser ES modules. */
export async function buildClientBundle(opts: BuildClientOptions): Promise<BuildClientResult> {
    const pages = await pagesWithDefaultExport(opts.pagesDir, discoverPages(opts.pagesDir));
    const entrySource = generateEntrySource(pages);
    const splitting = opts.splitting ?? true;
    fs.mkdirSync(opts.outDir, { recursive: true });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    const result = await esbuild.build({
        stdin: {
            contents: entrySource,
            resolveDir: opts.pagesDir,
            sourcefile: '__kusto_react_entry.tsx',
            loader: 'tsx',
        },
        absWorkingDir: opts.pagesDir,
        bundle: true,
        outdir: opts.outDir,
        entryNames: 'client-[hash]',
        chunkNames: 'chunks/[name]-[hash]',
        assetNames: ASSET_NAMES,
        publicPath: opts.publicPath,
        loader: ASSET_LOADERS,
        splitting,
        format: 'esm',
        platform: 'browser',
        target: ['es2020'],
        jsx: 'automatic',
        minify: opts.production,
        sourcemap: !opts.production,
        metafile: true,
        logLevel: 'silent',
        legalComments: opts.production ? 'none' : 'inline',
        define: { 'process.env.NODE_ENV': JSON.stringify(opts.production ? 'production' : 'development') },
        plugins: [kustoResolvePlugin({ pagesDir: opts.pagesDir, dedupe: true })],
    });

    // Metafile paths are relative to absWorkingDir; turn them into outDir-relative URLs.
    const rel = (p: string): string => path.relative(opts.outDir, path.resolve(opts.pagesDir, p)).split(path.sep).join('/');
    const outputs = result.metafile.outputs as Record<string, MetaOutput>;
    const byRel = new Map<string, MetaOutput>();
    for (const [p, out] of Object.entries(outputs)) byRel.set(rel(p), out);

    const staticGraph = (start: string): string[] => {
        const seen = new Set<string>();
        const visit = (file: string): void => {
            const out = byRel.get(file);
            if (!out) return;
            for (const imp of out.imports) {
                if (imp.kind !== 'import-statement' || imp.external) continue;
                const dep = rel(imp.path);
                if (!seen.has(dep)) {
                    seen.add(dep);
                    visit(dep);
                }
            }
        };
        visit(start);
        return [...seen];
    };
    const cssOf = (files: string[]): string[] => {
        const css: string[] = [];
        for (const f of files) {
            const bundle = byRel.get(f)?.cssBundle;
            if (bundle) css.push(rel(bundle));
        }
        return css;
    };

    let entry = '';
    for (const file of byRel.keys()) {
        if (/^client-[A-Z0-9]{8}\.js$/.test(file)) entry = file;
    }
    if (!entry) throw new Error('[kusto-react] esbuild produced no client entry');
    const entryImports = staticGraph(entry);

    const keyOf = new Map<string, string>();
    for (const p of pages) keyOf.set(p.importPath.slice(2), p.key); // './admin/X' -> 'admin/X'
    const pageAssets: Record<string, PageAssets> = Object.create(null);
    if (splitting) {
        for (const [file, out] of byRel) {
            if (!out.entryPoint || file === entry || !file.endsWith('.js')) continue;
            const key = keyOf.get(out.entryPoint.replace(/\\/g, '/').replace(/\.[^./]+$/, ''));
            if (!key) continue;
            const js = [file, ...staticGraph(file).filter((f) => !entryImports.includes(f))];
            pageAssets[key] = { js, css: cssOf(js) };
        }
    }

    return {
        pages,
        outDir: opts.outDir,
        entry,
        entryImports,
        entryCss: cssOf([entry, ...entryImports]),
        pageAssets,
        files: [...byRel.keys()],
        inputs: Object.keys(result.metafile.inputs as Record<string, unknown>)
            .filter((p) => !p.includes('node_modules') && !p.startsWith('<'))
            .map((p) => path.resolve(opts.pagesDir, p)),
    };
}
