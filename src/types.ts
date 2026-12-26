import type { Express, Router, RequestHandler } from 'express';
import type { DocumentParts, HtmlTag } from './document';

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
    /**
     * Extra `<head>` content of every page. A string is inserted as is, so it must be trusted. A list
     * of tags is escaped, gets the CSP nonce, and a page's `document` hook can replace its entries.
     */
    head?: string | HtmlTag[];
    /**
     * Per-request additions to the HTML document of every page: head tags, tags after `#root`,
     * attributes of `<html>` and `<body>`. Runs for documents only, not for client-side navigations.
     */
    document?: DocumentHook;
    /**
     * Component around every page, relative to `src/app` (e.g. `views/_app.tsx`), for providers,
     * banners and progress bars. It receives {@link LayoutProps} and stays mounted across client-side
     * navigations. It is not a page itself.
     */
    app?: string;
    /**
     * Whether pages may be shown by a client-side navigation. `false` always loads the document. A
     * function decides per request. Override per route. Default: `true`.
     */
    clientNavigation?: ClientNavigationRule;
    /**
     * Called when `props`, `title` or `document` throws, or when a page cannot be server-rendered. By default the
     * first three go to the app's error handler and a failed render falls back to CSR. Throw from
     * here to answer with an error instead. To answer yourself, finish (or await) the response before
     * returning, or return `true` when it is still being sent (`res.sendFile`).
     * Also called when only a part of a page fails: a promise among its `props` (`ctx.prop`), or a
     * `<Suspense>` part on the server. The page has been sent by then (`res.headersSent`), so an answer
     * comes too late.
     */
    onError?: (error: unknown, ctx: ReactErrorContext) => unknown;
    /**
     * Change the esbuild options of both bundles, just before each build: loaders, plugins, `alias`,
     * `define`, `target`. The options this package relies on (names, output, format, splitting) are
     * restored afterwards.
     */
    esbuild?: (options: Record<string, any>, ctx: { side: 'client' | 'server'; production: boolean }) => void;
    /**
     * Names of environment variables pages may read with `publicEnv(name)` from
     * `@expressjs-kusto/react/client`. Their values are sent to every visitor.
     */
    publicEnv?: string[];
    /**
     * Default rendering mode for all pages. When `true`, pages are server-rendered
     * (`renderToString`) and hydrated on the client; when `false`, pages are
     * client-rendered (CSR). `'stream'` is `true`, except that a page does not wait for the promises
     * among its `props`: it is sent at once, with a `<Suspense>` fallback in their place, and they
     * follow in the same response. Override per route with `GET_REACT(..., { ssr })`.
     * Default: `false` (CSR). SSR falls back to CSR if a page cannot be rendered
     * on the server.
     */
    ssr?: boolean | 'stream';
    /**
     * How long (ms) a promise among the `props` of a page may take. After that the page shows an error
     * in its place (`<Await errorElement>`). `Infinity`: no limit. Default: `10_000`.
     */
    streamTimeout?: number;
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
     * `script-src 'self'` policy needs no nonce at all. Only a page that is sent in pieces
     * (`ssr: 'stream'`) has inline scripts, because React needs them. They get this nonce, else one made
     * for the response, which is then added to the `Content-Security-Policy` header of that response.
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

/** What the hooks know about the page being served. */
export interface PageRequest {
    req: any;
    res: any;
    /** Page name, e.g. `admin/Dashboard`. */
    page: string;
    /** URL pattern of its `GET_REACT` route; `null` for `ext.render()`. */
    route: string | null;
    /** Id of the client build being served. */
    build: string;
}

export interface DocumentContext extends PageRequest {
    props: Record<string, unknown>;
    title: string;
    status: number;
}

export type DocumentHook = (ctx: DocumentContext) => DocumentParts | void | Promise<DocumentParts | void>;

export interface ReactErrorContext extends PageRequest {
    /** What failed: `props` (or `title`), the server `render`, or the `document` hook. */
    phase: 'props' | 'render' | 'document';
    /**
     * Name of the prop whose promise failed. The page has been sent by then (`res.headersSent`), with an
     * error in the place of this value.
     */
    prop?: string;
}

/** A client-side navigation the browser asks for. */
export interface ClientNavigation {
    req: any;
    /** The page on screen, as the browser reports it (path without query): a hint, never proof. `null` if unknown. */
    from: { page: string; path: string } | null;
    to: { page: string; url: string };
}

export type ClientNavigationRule = boolean | ((nav: ClientNavigation) => boolean);

/** Props of the `app` component and of layouts (`Page.layout`). */
export interface LayoutProps {
    /** Name of the page being shown. */
    page: string;
    /** That page's props. */
    pageProps: Record<string, any>;
    children?: any;
}

// `any`, so that props typed with an interface are accepted too.
type PageProps = Record<string, any>;

/** Options of `ext.render(req, res, page, options)`. */
export interface RenderOptions {
    /** Response status. Default: `200`. */
    status?: number;
    title?: string;
    props?: PageProps;
    ssr?: boolean | 'stream';
    document?: DocumentHook;
}

/** Per-route options for `router.GET_REACT(component, options)`. */
export interface ReactRouteOptions {
    /** Override the page `<title>`. A function gets the page's props. */
    title?: string | ((props: any, req: any) => string);
    /**
     * Static props serialized into the shell and passed to the page component. For request-derived
     * props, pass a function. It gets the arguments of a framework handler: `(req, res, injected,
     * repo, db)`. It may answer by itself (`res.redirect('/login')`); the page is then not rendered.
     * With `res.status(404)` the page is rendered with that status.
     */
    props?: PageProps | ((req: any, res: any, injected: any, repo: any, db: any) => PageProps | void | Promise<PageProps | void>);
    /** Path under the route file's URL, e.g. `/:id`. Default: `/`. */
    path?: string;
    /** Response status of the page. Default: `200`. */
    status?: number;
    /** Per-request additions to this page's HTML document, on top of `react({ document })`. */
    document?: DocumentHook;
    /**
     * `false`: this page is always loaded as a document, e.g. because it runs code outside React or
     * its props hold a one-time token. Overrides `react({ clientNavigation })`.
     */
    clientNavigation?: ClientNavigationRule;
    /** OpenAPI summary for this route (passed through to the docs system). */
    summary?: string;
    /**
     * Override the rendering mode for this route. `true` server-renders + hydrates, `'stream'` also
     * sends the page before the promises among its `props` are settled, `false` forces CSR. Defaults to
     * the extension-level `ssr` option.
     */
    ssr?: boolean | 'stream';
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
