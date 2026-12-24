import * as fs from 'fs';
import * as path from 'path';
import { discoverPages, generateRegistrySource, pagesWithDefaultExport, ASSET_LOADERS, ASSET_NAMES } from './bundler';
import { cssModulesPlugin } from './cssModules';
import { kustoResolvePlugin } from './esbuildPlugin';
import type { DiscoveredPage } from './types';

/**
 * React (and react-dom/react-router) must come from the host project at runtime, not be
 * bundled into the server module — a second copy would create two React instances
 * ("invalid hook call" / context mismatch). The subpath runtimes (`react/jsx-runtime`)
 * are externalized too because esbuild's automatic JSX runtime imports them.
 */
const SSR_EXTERNALS = [
    'react',
    'react/jsx-runtime',
    'react/jsx-dev-runtime',
    'react-dom',
    'react-dom/server',
    'react-router', // react-router v7: StaticRouter + core APIs live here
    'react-router-dom',
    'react-router-dom/server', // react-router v6: StaticRouter lives here
];

/**
 * Generate the server entry source that can load every page (on demand) and exports
 * `renderPage(name, props, url)` — the server-side counterpart of the client runtime.
 * It renders the named page to an HTML string inside a `react-router` `StaticRouter`.
 */
export function generateServerEntrySource(pages: DiscoveredPage[]): string {
    return `import React from 'react';
import { renderToString } from 'react-dom/server';
${generateRegistrySource(pages)}

// StaticRouter moved between major versions of react-router: it lives in
// 'react-router-dom/server' (v6) and in 'react-router' (v7+, which dropped the
// react-router-dom/server subpath). Resolve it at runtime against whatever the host
// installed so SSR works on both — a static import of one path crashes on the other.
function __resolveStaticRouter() {
  try { var rr = require('react-router'); if (rr && rr.StaticRouter) return rr.StaticRouter; } catch (e) {}
  try { var s = require('react-router-dom/server'); if (s && s.StaticRouter) return s.StaticRouter; } catch (e) {}
  throw new Error('Kusto React: StaticRouter not found. Install react-router (>=7) or react-router-dom (>=6).');
}
var StaticRouter = __resolveStaticRouter();

export function renderPage(name, props, url) {
  var load = __KUSTO_PAGES[name];
  if (!load) {
    throw new Error('Kusto React: page "' + name + '" was not found in the server bundle.');
  }
  var mod = load();
  var Page = mod && mod.__esModule ? mod.default : mod; // a CommonJS page: module.exports = Page
  if (!Page) {
    throw new Error('Kusto React: page "' + name + '" has no default export.');
  }
  return renderToString(
    React.createElement(StaticRouter, { location: url || '/' }, React.createElement(Page, props || {}))
  );
}
`;
}

export interface BuildServerOptions {
    /** Absolute path to the pages directory. */
    pagesDir: string;
    /** Absolute path of the server module to write (use a `.cjs` extension so it is always requirable). */
    outFile: string;
    /** Production mode (sets NODE_ENV for the bundled code). */
    production: boolean;
    /**
     * URL the client assets are served under. Static files pages import (images, fonts) resolve
     * to the same hashed URL as in the client bundle, so SSR markup and hydration agree.
     */
    publicPath?: string;
}

export interface BuildServerResult {
    pages: DiscoveredPage[];
    outFile: string;
}

/** A function that renders a page to an HTML string. Shape of the server bundle's `renderPage` export. */
export type RenderPage = (name: string, props: Record<string, unknown>, url: string) => string;

/** Bundle all discovered pages + the SSR runtime into a single Node CJS module via esbuild. */
export async function buildServerBundle(opts: BuildServerOptions): Promise<BuildServerResult> {
    const pages = await pagesWithDefaultExport(opts.pagesDir, discoverPages(opts.pagesDir));
    const entrySource = generateServerEntrySource(pages);
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    await esbuild.build({
        stdin: {
            contents: entrySource,
            resolveDir: opts.pagesDir,
            sourcefile: '__kusto_react_server_entry.tsx',
            loader: 'tsx',
        },
        bundle: true,
        outfile: opts.outFile,
        platform: 'node',
        format: 'cjs',
        jsx: 'automatic',
        minify: false,
        sourcemap: false,
        logLevel: 'silent',
        external: SSR_EXTERNALS,
        loader: ASSET_LOADERS,
        assetNames: ASSET_NAMES,
        publicPath: opts.publicPath,
        plugins: [kustoResolvePlugin({ pagesDir: opts.pagesDir, dedupe: false }), cssModulesPlugin(opts.pagesDir)],
        define: { 'process.env.NODE_ENV': JSON.stringify(opts.production ? 'production' : 'development') },
    });

    return { pages, outFile: opts.outFile };
}
