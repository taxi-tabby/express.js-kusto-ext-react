import * as fs from 'fs';
import * as path from 'path';
import type { DiscoveredPage } from './types';
import { kustoResolvePlugin, ownModulePath } from './esbuildPlugin';
import { cssModulesPlugin } from './cssModules';
import { describeServerOnly, findServerOnly } from './serverOnly';
import type { ServerOnlyHit } from './serverOnly';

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
 * Generate the server's page registry: `__KUSTO_PAGES[key]()` loads that page's module.
 *
 * - Lazy: a page's module runs on its first render, not when the bundle loads. A module that fails
 *   at load time (it reads `window`, say) then only affects the pages that import it; loading every
 *   page up front turned SSR off for the whole site.
 * - Null-prototype map: page keys come from filenames, so a file named `__proto__` or
 *   `constructor` must not collide with `Object.prototype`.
 */
export function generateRegistrySource(pages: DiscoveredPage[]): string {
    const loaders = pages
        .map((p) => `__KUSTO_PAGES[${JSON.stringify(p.key)}] = function () { return require(${JSON.stringify(p.importPath)}); };`)
        .join('\n');
    return `var __KUSTO_PAGES = Object.create(null);
${loaders}`;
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
    /** Absolute path of `src/app`: its server folders must not end up in the bundle (see `serverOnly`). */
    appDir?: string;
    /** Throw when server code is in the bundle, before any file reaches the public `outDir`. */
    rejectServerOnly?: boolean;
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
    /** CSS linked on every page: all pages' CSS without `splitting`, else none (see `pageAssets`). */
    entryCss: string[];
    /** Per page key (only with `splitting`). */
    pageAssets: Record<string, PageAssets>;
    /** Every file this build wrote, relative to `outDir` (for stale-file cleanup). */
    files: string[];
    /** Absolute paths of the project's own source files in the bundle (not node_modules). */
    inputs: string[];
    /** Server files whose code is part of the bundle, with the import chain that pulled them in. */
    serverOnly: ServerOnlyHit[];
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
        // Written below, after the serverOnly check: `outDir` is public.
        write: false,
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
        plugins: [kustoResolvePlugin({ pagesDir: opts.pagesDir, dedupe: true }), cssModulesPlugin(opts.pagesDir)],
    });

    const serverOnly = findServerOnly(result.metafile, opts.pagesDir, opts.appDir);
    if (opts.rejectServerOnly && serverOnly.length > 0) throw new Error(describeServerOnly(serverOnly, process.cwd()));
    fs.mkdirSync(opts.outDir, { recursive: true });
    await Promise.all(
        (result.outputFiles as { path: string; contents: Uint8Array }[]).map(async (file) => {
            await fs.promises.mkdir(path.dirname(file.path), { recursive: true });
            await fs.promises.writeFile(file.path, file.contents);
        }),
    );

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
        // The entry imports no CSS itself, but esbuild gives it one sheet with the CSS of everything it
        // can reach, dynamic imports included. Linking that would apply every page's CSS everywhere.
        entryCss: splitting ? [] : cssOf([entry, ...entryImports]),
        pageAssets,
        files: [...byRel.keys()],
        inputs: Object.keys(result.metafile.inputs as Record<string, unknown>)
            .filter((p) => !p.includes('node_modules') && !p.startsWith('<'))
            // A CSS Module reached through `composes` or `@import` only shows up as `kusto-css:<path>`.
            .map((p) => path.resolve(opts.pagesDir, p.replace(/^kusto-css:/, '')))
            .filter((p, i, all) => all.indexOf(p) === i),
        serverOnly,
    };
}
