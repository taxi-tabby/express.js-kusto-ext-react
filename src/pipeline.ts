import * as fs from 'fs';
import * as path from 'path';
import * as bundler from './bundler';
import * as serverBundle from './serverBundle';
import { compileCss } from './tailwind';
import { describeServerOnly } from './serverOnly';
import { contentHash, MANIFEST_FILE, removeStaleFiles, writeManifest } from './manifest';
import type { ClientManifest } from './manifest';
import type { ConfigureBuild } from './esbuildPlugin';
import type { KustoLog } from './types';

/** Where one build reads from and writes to. */
export interface AssetPaths {
    /** Pages directory (absolute). */
    pagesDir: string;
    /** Publicly served client assets directory (absolute). */
    clientDir: string;
    /** Server (SSR) bundle file (absolute). Lives outside `clientDir`, never served. */
    serverFile: string;
    /** Tailwind input CSS (absolute), or `null` when Tailwind is off. */
    cssEntry: string | null;
    /** URL the client assets are served under. */
    publicPath: string;
}

export interface BuildAssetsOptions extends AssetPaths {
    production: boolean;
    splitting: boolean;
    log: KustoLog;
    /**
     * What a failed client build does:
     * - `throw`: fail the whole build (production `onBuild`: a broken page or stylesheet must fail the deploy).
     * - `drop`: delete the manifest so stale code is never served, log, resolve `null` (dev boot).
     * - `keep`: keep serving the previous build, log, reject so the caller can report it (dev rebuild).
     */
    onClientError: 'throw' | 'drop' | 'keep';
    /**
     * Also fail the build when the server (SSR) bundle cannot be built, instead of dropping it and
     * falling back to CSR. Only with `onClientError: 'throw'`.
     */
    requireServer?: boolean;
    /** Absolute path of `src/app`, for the `serverOnly` check. */
    appDir?: string;
    /** Server code in the browser bundle: log a warning (default), fail the build, or ignore. */
    serverOnly?: 'warn' | 'error' | 'off';
    /** The `app` component (absolute): rendered around every page. */
    appFile?: string;
    /** The `esbuild` option. */
    configure?: ConfigureBuild;
    /** Receives the project source files the client bundle is made of (for the dev watcher). */
    onInputs?: (files: string[]) => void;
}

/** The manifest sits next to the server bundle: private, never under the served directory. */
export function manifestFileFor(serverFile: string): string {
    return path.join(path.dirname(serverFile), MANIFEST_FILE);
}

/**
 * Remove a now-untrustworthy build output so a failed (re)build never leaves stale code to be
 * served — a stale bundle is what turns a build error into a confusing "page not found" at
 * runtime. Best-effort: it must never throw out of an error path (a locked file on Windows can
 * raise EPERM/EBUSY).
 */
export function dropFile(file: string): void {
    try {
        fs.rmSync(file, { force: true });
    } catch {
        /* best effort — ignore lock/permission errors */
    }
}

const STYLES_FILE = /^styles-[A-Z0-9]{8}\.css$/;

/**
 * Build the client bundle (code-split, content-hashed), the server bundle and the Tailwind
 * stylesheet, then write the manifest that ties them together and delete files the previous
 * build left behind. Client and server bundles build in parallel; a broken server bundle degrades
 * gracefully (SSR falls back to CSR) unless `requireServer` is set.
 */
export async function buildAssets(opts: BuildAssetsOptions): Promise<ClientManifest | null> {
    const manifestFile = manifestFileFor(opts.serverFile);

    let serverError: { error: unknown } | null = null;
    const serverBuild = serverBundle
        .buildServerBundle({ pagesDir: opts.pagesDir, outFile: opts.serverFile, production: opts.production, publicPath: opts.publicPath, appFile: opts.appFile, configure: opts.configure })
        .then(({ pages }) => opts.log.Info(`React server bundle built: ${pages.length} page(s)`))
        .catch((error) => {
            if (opts.onClientError === 'keep') {
                opts.log.Error('React server bundle rebuild failed; still serving the previous one', { error });
                return;
            }
            dropFile(opts.serverFile);
            if (opts.requireServer && opts.onClientError === 'throw') {
                serverError = { error };
                return;
            }
            opts.log.Error('React server bundle build failed; removed the stale bundle so SSR falls back to CSR', { error });
        });

    let client: bundler.BuildClientResult;
    try {
        client = await bundler.buildClientBundle({
            pagesDir: opts.pagesDir,
            outDir: opts.clientDir,
            publicPath: opts.publicPath,
            production: opts.production,
            splitting: opts.splitting,
            appDir: opts.appDir,
            appFile: opts.appFile,
            configure: opts.configure,
            rejectServerOnly: opts.serverOnly === 'error',
        });
        if (client.serverOnly.length > 0 && opts.serverOnly !== 'off') {
            opts.log.Warn(describeServerOnly(client.serverOnly, process.cwd()));
        }
    } catch (error) {
        await serverBuild;
        if (opts.onClientError === 'throw') throw error;
        if (opts.onClientError === 'keep') {
            opts.log.Error('React client bundle rebuild failed; still serving the previous build', { error });
            throw error;
        }
        dropFile(manifestFile);
        opts.log.Error('React client bundle build failed; removed the stale manifest so old code is not served', { error });
        return null;
    }
    opts.log.Info(`React client bundle built: ${client.pages.length} page(s) -> ${client.entry}`);
    opts.onInputs?.(client.inputs);
    await serverBuild;
    if (serverError) throw (serverError as { error: unknown }).error;

    let stylesFile: string | null = null;
    if (opts.cssEntry) {
        try {
            const css = await compileCss({ cssEntry: opts.cssEntry, baseDir: opts.pagesDir, production: opts.production });
            stylesFile = `styles-${contentHash(css)}.css`;
            fs.writeFileSync(path.join(opts.clientDir, stylesFile), css, 'utf-8');
            opts.log.Info(`Tailwind CSS built -> ${stylesFile}`);
        } catch (error) {
            // A dev rebuild keeps serving the previous build (and its stylesheet) rather than
            // reloading pages without any styles; the caller shows the error. A real build fails: an
            // unstyled site must not reach production with exit code 0.
            if (opts.onClientError !== 'drop') throw error;
            opts.log.Warn('Tailwind CSS build failed; styles may be missing', { error });
        }
    }

    const css = [...(stylesFile ? [stylesFile] : []), ...client.entryCss];
    const pages: ClientManifest['pages'] = Object.create(null);
    for (const [key, assets] of Object.entries(client.pageAssets)) {
        pages[key] = { js: assets.js, css: assets.css.filter((f) => !css.includes(f)) };
    }
    // Without splitting there are no page chunks, but the server still needs the list of page names.
    for (const p of client.pages) pages[p.key] ??= { js: [], css: [] };
    const build = contentHash([client.entry, ...css, ...client.files.sort()].join('\n'));
    const mode = opts.production ? 'production' : 'development';
    const manifest: ClientManifest = { version: 1, mode, build, entry: client.entry, entryImports: client.entryImports, css, pages };
    writeManifest(manifestFile, manifest);

    const keep = new Set([...client.files, ...(stylesFile ? [stylesFile] : [])]);
    removeStaleFiles(opts.clientDir, keep, (rel) => bundler.isClientOutput(rel) || STYLES_FILE.test(rel));
    return manifest;
}
