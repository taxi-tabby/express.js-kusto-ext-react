import * as fs from 'fs';
import * as path from 'path';
import type { DiscoveredPage } from './types';
import { configureBuild, kustoResolvePlugin, ownModulePath } from './esbuildPlugin';
import type { ConfigureBuild } from './esbuildPlugin';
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
 * to the runtime's `boot`. `runtimePath` is the absolute path of the runtime module. The `app`
 * component is loaded with `import()` too: only then does esbuild emit its CSS as a file of its own.
 */
export function generateEntrySource(pages: DiscoveredPage[], runtimePath: string = ownModulePath('runtime'), appFile?: string): string {
    const loaders = pages
        .map((p) => `__KUSTO_LOADERS[${JSON.stringify(p.key)}] = function () { return import(${JSON.stringify(p.importPath)}); };`)
        .join('\n');
    return `import { boot } from ${JSON.stringify(runtimePath)};

// Null prototype: page keys come from filenames, so "__proto__" or "constructor" are plain keys.
var __KUSTO_LOADERS = Object.create(null);
${appFile ? `// First, so that its CSS comes first where all CSS is in one sheet.\nvar __KUSTO_APP = function () { return import(${JSON.stringify(appFile)}); };\n` : ''}${loaders}

boot({ loaders: __KUSTO_LOADERS${appFile ? ', app: __KUSTO_APP' : ''} });
`;
}

const ENTRY_SOURCE = '__kusto_react_entry.tsx';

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
    /** The `app` component (absolute): rendered around every page, not a page itself. */
    appFile?: string;
    /** The `esbuild` option. */
    configure?: ConfigureBuild;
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

interface OutputFile {
    path: string;
    contents: Uint8Array;
}

interface MetaOutput {
    exports?: string[];
    inputs?: Record<string, unknown>;
    entryPoint?: string;
    cssBundle?: string;
    imports: { path: string; kind: string; external?: boolean }[];
}

/**
 * Names this bundler generates in the client directory (safe to delete when stale). Only
 * content-hashed names: a user file that happens to sit in `assets/` is never touched.
 */
export function isClientOutput(rel: string): boolean {
    return /^(client|chunks\/[^/]*|assets\/[^/]+)-[A-Z0-9]{8}\.[A-Za-z0-9]+(\.map)?$/.test(rel);
}

/** esbuild options that decide how a source file is parsed. */
const PARSE_OPTIONS = ['loader', 'jsx', 'jsxDev', 'jsxFactory', 'jsxFragment', 'jsxImportSource', 'tsconfig', 'tsconfigRaw', 'target', 'supported'];

function parseOptions(config: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = { jsx: 'automatic' };
    for (const key of PARSE_OPTIONS) if (config[key] !== undefined) out[key] = config[key];
    return out;
}

interface Metafile {
    inputs: Record<string, { imports: { path: string; kind: string; original?: string; external?: boolean }[] }>;
    outputs: Record<string, MetaOutput>;
}

/** The real path: a linked folder, or other letter case on Windows, is still the same file. */
function realPath(file: string): string {
    try {
        return fs.realpathSync.native(file);
    } catch {
        return path.resolve(file);
    }
}

/**
 * Which of the files have a default export, in as few builds as possible: a failed build names the files
 * at fault, and the others are tried again without them. `null` for a file that cannot be built.
 */
async function defaultExports(files: string[], root: string, options: Record<string, any>): Promise<Map<string, boolean | null>> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    const base = realPath(root);
    const found = new Map<string, boolean | null>();
    let left = files;
    while (left.length > 0) {
        try {
            const result = await esbuild.build({
                ...options,
                entryPoints: left,
                absWorkingDir: root,
                outdir: path.join(root, '__kusto_scan__'),
                write: false,
                format: 'esm',
                metafile: true,
                logLevel: 'silent',
                logLimit: 0,
            });
            const yes = new Set<string>();
            for (const out of Object.values((result.metafile as Metafile).outputs)) {
                if (out.entryPoint && out.exports?.includes('default')) yes.add(realPath(path.resolve(base, out.entryPoint)));
            }
            for (const file of left) found.set(file, yes.has(realPath(file)));
            break;
        } catch (error) {
            const errors = (error as { errors?: { location?: { file: string } | null }[] }).errors ?? [];
            const bad = new Set(errors.flatMap((e) => (e.location ? [realPath(path.resolve(base, e.location.file))] : [])));
            const failed = left.filter((file) => bad.has(realPath(file)));
            // No file named (a plugin threw, say): nothing can be said about any of them.
            for (const file of failed.length > 0 ? failed : left) found.set(file, null);
            left = failed.length > 0 ? left.filter((file) => !failed.includes(file)) : [];
        }
    }
    return found;
}

/** {@link defaultExports} with all options and plugins of the real build, but without following imports. */
function defaultExportsAsBuilt(files: string[], root: string, config: Record<string, any>): Promise<Map<string, boolean | null>> {
    const alone = {
        name: 'kusto-react-alone',
        setup(build: any) {
            build.onResolve({ filter: /.*/ }, (a: any) => (a.kind === 'entry-point' ? undefined : { path: a.path, external: true }));
        },
    };
    return defaultExports(files, root, { ...parseOptions(config), define: config.define, plugins: [alone, ...(config.plugins ?? [])], bundle: true });
}

/**
 * The discovered modules that can be pages: those with a default export (the component). The
 * pages dir usually also holds helpers (`api.ts`, `board-model.ts`, ...). Giving each of those
 * its own `import()` would make every one a split point, so esbuild would carve the shared code
 * into hundreds of tiny chunks and a single page would pull dozens of files. Helpers are instead
 * bundled into the chunks of the pages that use them. Uses one fast esbuild pass without bundling. Files it
 * cannot read (a plugin has to transform them, say) are looked at again with the plugins, so that they never turn
 * the others (server-only helpers among them) into public pages. A file that cannot be built at all
 * is kept: the real build reports the error.
 */
export async function pagesWithDefaultExport(
    pagesDir: string,
    pages: DiscoveredPage[],
    config: Record<string, any> = {},
): Promise<DiscoveredPage[]> {
    if (pages.length === 0) return pages;
    const fileOf = new Map<DiscoveredPage, string>();
    for (const p of pages) {
        const file = pageFile(pagesDir, p.key);
        if (file) fileOf.set(p, file);
    }
    const found = await defaultExports([...fileOf.values()], pagesDir, { ...parseOptions(config), bundle: false });
    const unread = [...found].filter(([, has]) => has === null).map(([file]) => file);
    for (const [file, has] of await defaultExportsAsBuilt(unread, pagesDir, config)) found.set(file, has);
    return pages.filter((p) => {
        const file = fileOf.get(p);
        return !file || found.get(file) !== false;
    });
}

/** The source file of a page key. */
function pageFile(pagesDir: string, key: string): string | undefined {
    const file = PAGE_EXTENSIONS.map((ext) => path.join(pagesDir, key) + ext).find((f) => fs.existsSync(f));
    return file && path.resolve(file);
}

/** The pages of a build: every module with a default export, except the `app` component. */
export async function buildablePages(pagesDir: string, appFile?: string, config: Record<string, any> = {}): Promise<DiscoveredPage[]> {
    let pages = discoverPages(pagesDir);
    if (appFile) {
        if (!fs.existsSync(appFile)) throw new Error(`[kusto-react] The app component ${appFile} does not exist (react({ app }), relative to src/app).`);
        const file = path.resolve(appFile);
        if ((await defaultExportsAsBuilt([file], path.dirname(file), config)).get(file) === false) {
            throw new Error(`[kusto-react] The app component ${appFile} has no default export.`);
        }
        const app = realPath(file);
        pages = pages.filter((p) => realPath(pageFile(pagesDir, p.key) ?? '') !== app);
    }
    return pagesWithDefaultExport(pagesDir, pages, config);
}

/** Namespace of a metafile input (`kusto-css:...`), or `file`. A single letter is a Windows drive. */
function splitInput(input: string): [namespace: string, path: string] {
    const m = /^([\w-]{2,}):/.exec(input);
    return m ? [m[1], input.slice(m[0].length)] : ['file', input];
}

/**
 * The CSS files the app component always applies: those it reaches without a condition. A sheet imported as
 * `@import "x.css" print` is in the app's CSS too, but a page that imports it needs its own copy.
 */
function unconditionalCss(meta: Metafile, app: string, root: string): Set<string> {
    const seen = new Set<string>();
    const visit = (input: string): void => {
        if (seen.has(input)) return;
        seen.add(input);
        const imports = (meta.inputs[input]?.imports ?? []).filter((i) => !i.external);
        const rules = imports.filter((i) => i.kind === 'import-rule');
        let source: string | null = null;
        if (rules.length > 0) {
            try {
                source = fs.readFileSync(path.resolve(root, splitInput(input)[1]), 'utf8').replace(/\/\*[^]*?\*\//g, '');
            } catch {
                /* made by a plugin: its conditions are unknown */
            }
        }
        // Conditions of every `@import` in the file, by the specifier.
        const plain = new Set<string>();
        const conditional = new Set<string>();
        for (const m of (source ?? '').matchAll(/@import\s+(?:url\(\s*)?(?:"([^"]*)"|'([^']*)'|([^\s"')]+))\s*\)?([^;]*)(?:;|$)/gi)) {
            (m[4].trim() ? conditional : plain).add(m[1] ?? m[2] ?? m[3]);
        }
        for (const imp of imports) {
            const name = imp.original ?? '';
            // Not written in a CSS Module: it stands for a `composes ... from`, which has no condition.
            const always = plain.has(name) || (source !== null && splitInput(input)[0] === 'kusto-css');
            if (imp.kind !== 'import-rule' || (always && !conditional.has(name))) visit(imp.path);
        }
    };
    visit(app);
    return seen;
}

/**
 * The stylesheets of `pages` without the files in `without`. A page's sheet contains all CSS it imports. What
 * the app component imports too is already applied, and a second copy would undo the app's overrides.
 * CSS cannot be cut out of a finished sheet, so these sheets are built again; only the CSS is used.
 */
async function buildPageCss(
    config: Record<string, any>,
    root: string,
    pages: string[],
    without: Set<string>,
): Promise<{ css: Map<string, string>; outputs: Record<string, MetaOutput>; files: OutputFile[] }> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    const inputs = [...without].map(splitInput);
    // A plugin's paths are often files too (CSS Modules), which may be spelled differently in this build.
    const same = (ns: string, file: string): string =>
        `${ns}:${ns === 'file' || path.isAbsolute(file) ? realPath(path.resolve(root, file)) : file.replace(/\\/g, '/')}`;
    const skipped = new Set(inputs.map(([ns, file]) => same(ns, file)));
    const skip = {
        name: 'kusto-react-app-css',
        setup(build: any) {
            for (const namespace of new Set(inputs.map(([ns]) => ns))) {
                build.onLoad({ filter: /.*/, namespace }, (a: any) => {
                    return skipped.has(same(namespace, a.path)) ? { contents: '', loader: 'css' } : undefined;
                });
            }
        },
    };
    const { stdin: _stdin, ...rest } = config;
    const result = await esbuild.build({
        ...rest,
        entryPoints: pages,
        entryNames: config.chunkNames,
        splitting: false,
        plugins: [skip, ...config.plugins],
    });
    const isJs = (file: string): boolean => /\.js(\.map)?$/.test(file);
    const outputs: Record<string, MetaOutput> = {};
    const css = new Map<string, string>();
    for (const [file, out] of Object.entries((result.metafile as Metafile).outputs)) {
        if (!isJs(file)) outputs[file] = out;
        else if (out.entryPoint) css.set(out.entryPoint, out.cssBundle ?? '');
    }
    return { css, outputs, files: result.outputFiles.filter((f: OutputFile) => !isJs(f.path)) };
}

/**
 * Every rule of `part` is in `whole` too. Not so when a plugin leaves naming classes to esbuild: it picks
 * the short names per build, so the sheet of a second build does not fit the first one's JS.
 */
function isPartOf(part: string, whole: string): boolean {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const postcss = require('postcss');
    const rules = (css: string): string[] => postcss.parse(css).nodes.filter((n: any) => n.type !== 'comment').map((n: any) => n.toString().replace(/\s+/g, ' '));
    const all = new Set(rules(whole));
    return rules(part).every((rule) => all.has(rule));
}

/** Bundle the client runtime + every page (code-split per page) as browser ES modules. */
export async function buildClientBundle(opts: BuildClientOptions): Promise<BuildClientResult> {
    const splitting = opts.splitting ?? true;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    const production = opts.production;
    const config = configureBuild({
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
    }, opts.configure, { side: 'client', production });
    const pages = await buildablePages(opts.pagesDir, opts.appFile, config);
    const result = await esbuild.build({
        ...config,
        stdin: {
            contents: generateEntrySource(pages, undefined, opts.appFile),
            resolveDir: opts.pagesDir,
            sourcefile: ENTRY_SOURCE,
            loader: 'tsx',
        },
    });

    const serverOnly = findServerOnly(result.metafile, opts.pagesDir, opts.appDir);
    if (opts.rejectServerOnly && serverOnly.length > 0) throw new Error(describeServerOnly(serverOnly, process.cwd()));
    // Metafile paths are relative to the real absWorkingDir (it may be a link); turn them into outDir-relative URLs.
    const root = realPath(opts.pagesDir);
    const rel = (p: string): string => path.relative(opts.outDir, path.resolve(root, p)).split(path.sep).join('/');
    const outputs = result.metafile.outputs as Record<string, MetaOutput>;
    const outputFiles = result.outputFiles as OutputFile[];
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
    // Output of each module the entry loads with `import()`, by the specifier it is written with. (Comparing
    // file paths fails for linked folders and, on Windows, for other letter case.)
    const lazyOutput = new Map<string, string>();
    if (splitting) {
        const { inputs } = result.metafile as Metafile;
        const outputOf = new Map<string, string>();
        for (const [file, out] of byRel) if (out.entryPoint && file !== entry && file.endsWith('.js')) outputOf.set(out.entryPoint, file);
        for (const imp of inputs[byRel.get(entry)!.entryPoint!]?.imports ?? []) {
            const file = outputOf.get(imp.path);
            if (file && imp.original) lazyOutput.set(imp.original, file);
        }
    }

    // The app component's chunk is needed on every page: preload it and link its CSS like the entry's.
    const appCss: string[] = [];
    const appOutput = opts.appFile && lazyOutput.get(opts.appFile);
    if (appOutput) {
        const js = [appOutput, ...staticGraph(appOutput)];
        appCss.push(...cssOf(js));
        entryImports.push(...js.filter((f) => !entryImports.includes(f)));
    }

    const pageAssets: Record<string, PageAssets> = Object.create(null);
    for (const p of pages) {
        const file = lazyOutput.get(p.importPath);
        if (!file) {
            if (splitting) throw new Error(`[kusto-react] The build has no chunk for the page "${p.key}".`);
            continue;
        }
        const js = [file, ...staticGraph(file).filter((f) => !entryImports.includes(f))];
        pageAssets[p.key] = { js, css: cssOf([file, ...staticGraph(file)]) };
    }

    // CSS a page shares with the app component belongs to the app's sheet only.
    const inputsOf = (files: string[]): string[] => files.flatMap((f) => Object.keys(byRel.get(f)?.inputs ?? {}));
    const always = appOutput ? unconditionalCss(result.metafile, byRel.get(appOutput)!.entryPoint!, root) : new Set<string>();
    const inApp = new Set(inputsOf(appCss).filter((input) => always.has(input)));
    const sharing = Object.keys(pageAssets).filter((key) => inputsOf(pageAssets[key].css.filter((f) => !appCss.includes(f))).some((input) => inApp.has(input)));
    if (sharing.length > 0) {
        const entries = new Map(sharing.map((key) => [key, byRel.get(pageAssets[key].js[0])!.entryPoint!]));
        const rebuilt = await buildPageCss(config, root, [...new Set(entries.values())].map((p) => path.resolve(root, p)), inApp);
        const textOf = (files: OutputFile[], name: string): string => Buffer.from(files.find((f) => rel(f.path) === name)?.contents ?? '').toString('utf8');
        const old = new Set(sharing.flatMap((key) => pageAssets[key].css));
        for (const key of sharing) {
            const css = rebuilt.css.get(entries.get(key)!);
            if (css === undefined) continue;
            const before = pageAssets[key].css.map((f) => textOf(outputFiles, f)).join('\n');
            if (!css) pageAssets[key].css = [];
            else if (isPartOf(textOf(rebuilt.files, rel(css)), before)) pageAssets[key].css = [rel(css)];
        }
        const linked = new Set([...appCss, ...Object.values(pageAssets).flatMap((a) => a.css)]);
        for (const file of old) {
            if (linked.has(file)) continue;
            byRel.delete(file);
            byRel.delete(`${file}.map`);
        }
        for (const [p, out] of Object.entries(rebuilt.outputs)) {
            const file = rel(p);
            if (!/\.css(\.map)?$/.test(file) || linked.has(file.replace(/\.map$/, ''))) byRel.set(file, out);
        }
        outputFiles.push(...rebuilt.files);
    }

    fs.mkdirSync(opts.outDir, { recursive: true });
    const written = new Set<string>();
    await Promise.all(
        outputFiles.map(async (file) => {
            const name = rel(file.path);
            if (written.has(name) || !byRel.has(name)) return;
            written.add(name);
            await fs.promises.mkdir(path.dirname(file.path), { recursive: true });
            await fs.promises.writeFile(file.path, file.contents);
        }),
    );

    return {
        pages,
        outDir: opts.outDir,
        entry,
        entryImports,
        // The entry imports no CSS itself, but esbuild gives it one sheet with the CSS of everything it
        // can reach, dynamic imports included. Linking that would apply every page's CSS everywhere.
        entryCss: splitting ? appCss : cssOf([entry, ...entryImports]),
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
