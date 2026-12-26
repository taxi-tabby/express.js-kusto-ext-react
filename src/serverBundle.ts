import * as fs from 'fs';
import * as path from 'path';
import { buildablePages, generateRegistrySource, ASSET_LOADERS, ASSET_NAMES } from './bundler';
import { cssModulesPlugin } from './cssModules';
import { CLIENT_MODULE } from './constants';
import { configureBuild, kustoResolvePlugin } from './esbuildPlugin';
import type { ConfigureBuild } from './esbuildPlugin';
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
 * `renderPage(name, props, url, env)` — the server-side counterpart of the client runtime.
 * It renders the named page to an HTML string inside a `react-router` `StaticRouter`. The layouts and
 * the `app` component wrap it exactly as in the runtime (KustoApp), or hydration would fail.
 * `streamPage(name, props, url, env, options)` renders the same page in pieces.
 */
export function generateServerEntrySource(pages: DiscoveredPage[], appFile?: string): string {
    return `import React from 'react';
import { renderToPipeableStream, renderToString } from 'react-dom/server';
import { __setPublicEnv } from ${JSON.stringify(CLIENT_MODULE)};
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

function __loadApp() {${appFile ? ` return __component(require(${JSON.stringify(appFile)}));` : ' return null;'} }
// A CommonJS module: module.exports = Component
function __component(mod) { return mod && mod.__esModule ? mod.default : mod; }

function __element(name, props, url, env) {
  __setPublicEnv(env || {}); // before the page's module runs: it may read a value at load time
  var load = __KUSTO_PAGES[name];
  if (!load) {
    throw new Error('Kusto React: page "' + name + '" was not found in the server bundle.');
  }
  var Page = __component(load());
  if (!Page) {
    throw new Error('Kusto React: page "' + name + '" has no default export.');
  }
  var pageProps = props || {};
  var around = { page: name, pageProps: pageProps };
  var element = React.createElement(Page, pageProps);
  [].concat(Page.layout || []).reverse().forEach(function (Layout) {
    element = React.createElement(Layout, around, element);
  });
  var App = __loadApp();
  ${appFile ? `if (!App) throw new Error('Kusto React: the app component has no default export.');` : ''}
  if (App) element = React.createElement(App, around, element);
  return React.createElement(StaticRouter, { location: url || '/' }, element);
}

export function renderPage(name, props, url, env) {
  return renderToString(__element(name, props, url, env));
}

export function streamPage(name, props, url, env, options) {
  return renderToPipeableStream(__element(name, props, url, env), options);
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
    /** The `app` component (absolute): rendered around every page. */
    appFile?: string;
    /** The `esbuild` option. */
    configure?: ConfigureBuild;
}

export interface BuildServerResult {
    pages: DiscoveredPage[];
    outFile: string;
}

/** A function that renders a page to an HTML string. Shape of the server bundle's `renderPage` export. */
export type RenderPage = (name: string, props: Record<string, unknown>, url: string, env?: Record<string, string>) => string;

/** The options of React's `renderToPipeableStream` that are used here. */
export interface PageStreamOptions {
    /** CSP nonce of the inline scripts that put late parts in place. */
    nonce?: string;
    progressiveChunkSize?: number;
    onShellReady?(): void;
    onShellError?(error: unknown): void;
    onAllReady?(): void;
    onError?(error: unknown): string | void;
}

/** What React's `renderToPipeableStream` returns. */
export interface PageStream {
    pipe(destination: any): unknown;
    abort(reason?: unknown): void;
}

/** A function that renders a page in pieces. Shape of the server bundle's `streamPage` export. */
export type StreamPage = (
    name: string,
    props: Record<string, unknown>,
    url: string,
    env: Record<string, string> | undefined,
    options: PageStreamOptions,
) => PageStream;

/** Bundle all discovered pages + the SSR runtime into a single Node CJS module via esbuild. */
export async function buildServerBundle(opts: BuildServerOptions): Promise<BuildServerResult> {
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    const config = configureBuild({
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
    }, opts.configure, { side: 'server', production: opts.production });
    const pages = await buildablePages(opts.pagesDir, opts.appFile, config);
    await esbuild.build({
        ...config,
        stdin: {
            contents: generateServerEntrySource(pages, opts.appFile),
            resolveDir: opts.pagesDir,
            sourcefile: '__kusto_react_server_entry.tsx',
            loader: 'tsx',
        },
    });

    return { pages, outFile: opts.outFile };
}
