import type { Express, Router, RequestHandler } from 'express';

/**
 * Minimal structural mirror of the Express.js-Kusto core extension contract
 * (`@lib/extensions/extensionTypes`). The core validates extensions *structurally*
 * at load time, so this package depends only on these shapes — not on the core
 * package — which keeps it independently buildable and publishable. These must stay
 * structurally compatible with the core's contract.
 */

/** Stable router context an extension router method receives (mirror of core `RouterContext`). */
export interface KustoRouterContext {
    router: Router;
    basePath: string;
    wrapHandler(handler: (...args: any[]) => any, serialize?: any): RequestHandler;
    wrapMiddleware(handler: (...args: any[]) => any): RequestHandler;
    registerDocumentation(method: string, path: string, config: any): void;
    [key: string]: any;
}

/** Minimal logger surface (mirror of the core `log`). */
export interface KustoLog {
    Info(message: string, meta?: any): void;
    Warn(message: string, meta?: any): void;
    Error(message: string, meta?: any): void;
    Debug?(message: string, meta?: any): void;
    [level: string]: any;
}

/** Context for `onInit` (mirror of core `ExtensionInitContext`). */
export interface KustoExtensionInitContext {
    app: Express;
    config: Record<string, any>;
    registerMiddleware(mw: RequestHandler): void;
    log: KustoLog;
}

/** Context for `onBuild` (mirror of core `ExtensionBuildContext`). */
export interface KustoExtensionBuildContext {
    rootDir: string;
    appDir: string;
    isProduction: boolean;
    log: KustoLog;
}

/** A Kusto extension object (mirror of core `KustoExtension`). */
export interface KustoExtension {
    name: string;
    version?: string;
    routerMethods?: Record<string, (ctx: KustoRouterContext, ...args: any[]) => void>;
    onInit?(ctx: KustoExtensionInitContext): void | Promise<void>;
    onBuild?(ctx: KustoExtensionBuildContext): void | Promise<void>;
}

/** Options for the React extension factory `react(options)`. */
export interface ReactExtensionOptions {
    /** Directory (relative to the app workspace `src/app`) holding React page components. Default: `views`. */
    pagesDir?: string;
    /** URL prefix the built client assets are served under. Default: `/__kusto_react`. */
    mountPath?: string;
    /** Output directory (relative to project root) for built client assets. Default: `.kusto/react`. */
    outDir?: string;
    /**
     * Folder (relative to project root) for the private build files: the server bundle and the
     * manifest. Default: next to `outDir` (`.kusto/react-server`). Set it when `outDir` is inside
     * `public/`, or the server code of your pages is downloadable.
     */
    serverOutDir?: string;
    /** Default `<title>` for rendered pages. Default: `Kusto React`. */
    title?: string;
    /**
     * Force production mode (minified bundle, no dev rebuild) or dev mode. Default: from `NODE_ENV`
     * (`production` or `prod`). Dev builds go to `<outDir>-dev` and never replace a production build.
     */
    production?: boolean;
    /** Compile Tailwind CSS (v4) and link it into every shell. Default: `true`. */
    tailwind?: boolean;
    /** Tailwind input CSS path (relative to `src/app`). If absent, a default `@import "tailwindcss";` is used. Default: `views/app.css`. */
    cssEntry?: string;
    /** Extra `<head>` HTML injected into every shell (e.g. stylesheet links). */
    head?: string;
    /**
     * Default rendering mode for all pages. When `true`, pages are server-rendered
     * (`renderToString`) and hydrated on the client; when `false`, pages are
     * client-rendered (CSR). Override per route with `GET_REACT(..., { ssr })`.
     * Default: `false` (CSR). SSR falls back to CSR if a page cannot be rendered
     * on the server.
     */
    ssr?: boolean;
    /** Client-side navigation between `GET_REACT` pages. */
    navigation?: ReactNavigationOptions;
    /**
     * Split every page into its own chunk, loaded on demand (the current page's chunks are
     * `modulepreload`ed). Default: `true`.
     */
    splitting?: boolean;
    /**
     * CSP nonce for the shell's module script, per request. Default: `res.locals.cspNonce`
     * (the convention used with helmet), else none. The shell runs no inline script, so a plain
     * `script-src 'self'` policy needs no nonce at all.
     */
    nonce?: (req: any, res: any) => string | undefined;
    /**
     * What to do when server code ends up in the browser bundle, where anyone can read it: files
     * named `*.server.ts`, or files in `db`, `extensions`, `injectable`, `repos` or `routes` under
     * `src/app`. `warn` logs the import chain, `error` fails the build. Default: `warn`.
     */
    serverOnly?: 'warn' | 'error' | 'off';
    /** Dev only: rebuild when files under the pages dir change and live-reload open pages. Default: `true`. */
    watch?: boolean;
    /** `<html lang>` of the shell. Default: `en`. */
    lang?: string;
}

/** Client-side navigation settings (`react({ navigation })`). */
export interface ReactNavigationOptions {
    /**
     * Prefetch a page's data and code when a link to it is hovered (65 ms), focused or touched,
     * so the click is instant. Opt a link out with `data-kusto-prefetch="false"`. Skipped when
     * the browser asks to save data. Default: `true`.
     */
    prefetch?: boolean;
    /** How long (ms) a prefetched page may be used by a navigation. Default: `5000`. */
    prefetchTtl?: number;
    /**
     * Also navigate client-side for plain same-origin `<a href>` clicks, not just `<Link>`.
     * Opt a link out with `data-kusto-reload`, `rel="external"`, `target` or `download`.
     * Default: `false`.
     */
    anchors?: boolean;
}

/** Per-route options for `router.GET_REACT(component, options)`. */
export interface ReactRouteOptions {
    /** Override the page `<title>`. */
    title?: string;
    /**
     * Static props serialized into the shell and passed to the page component.
     * For request-derived props, pass a function `(req) => props`. It may answer by itself
     * (`req.res.redirect('/login')`); the page is then not rendered.
     */
    props?: Record<string, unknown> | ((req: any) => Record<string, unknown> | Promise<Record<string, unknown>>);
    /** OpenAPI summary for this route (passed through to the docs system). */
    summary?: string;
    /**
     * Override the rendering mode for this route. `true` server-renders + hydrates,
     * `false` forces CSR. Defaults to the extension-level `ssr` option.
     */
    ssr?: boolean;
    /**
     * `false`: never prefetch this page, so `props` only runs for a real visit. For pages whose
     * props have side effects (consume a token, mark as read) or are expensive. Default: `true`.
     */
    prefetch?: boolean;
}

/** A discovered React page (file under the pages directory). */
export interface DiscoveredPage {
    /** Page key, e.g. `Home` or `admin/Dashboard` (used by `GET_REACT('Home')`). */
    key: string;
    /** Import specifier relative to the pages directory, e.g. `./Home`. */
    importPath: string;
}
