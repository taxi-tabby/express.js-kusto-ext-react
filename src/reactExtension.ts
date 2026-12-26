import * as path from 'path';
import * as fs from 'fs';
import { randomBytes } from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import type {
    KustoExtension,
    KustoRouterContext,
    KustoExtensionInitContext,
    KustoExtensionBuildContext,
    ReactExtensionOptions,
    ReactRouteOptions,
    KustoLog,
    ClientNavigationRule,
    DocumentContext,
    DocumentHook,
    PageRequest,
    ReactErrorContext,
    RenderOptions,
} from './types';
import { mergeParts, renderTags } from './document';
import type { DocumentParts } from './document';
import { renderShell, renderShellParts, toSerializableProps, DEFAULT_NAVIGATION } from './shell';
import type { ShellHtml, ShellParams } from './shell';
import type { RenderPage, StreamPage } from './serverBundle';
import { Deferred } from './deferred';
import { allowNonce, scriptsForbidden } from './csp';
import { isCrawler, PageRender, sendInPieces } from './streaming';
import { DOCUMENT_ONLY_STATUS, FROM_HEADER, NAV_HEADER, RELOAD_HEADER } from './constants';
import type { NavigationSettings, NavPayload } from './constants';
import { HASHED_ASSET, readManifest } from './manifest';
import type { ClientManifest } from './manifest';
import { buildAssets, manifestFileFor } from './pipeline';
import { DevReloadHub, formatBuildError, watchSources } from './devReload';

const DEFAULTS = {
    pagesDir: 'views',
    mountPath: '/__kusto_react',
    outDir: '.kusto/react',
    title: 'Kusto React',
    cssEntry: 'views/app.css',
    streamTimeout: 10_000,
};

/** Path of the dev live-reload stream, under the mount path. */
const DEV_EVENTS_PATH = '/__kusto_dev/events';

/** Normalize a mount path to a leading slash and no trailing slash. */
function normalizeMount(mount: string): string {
    let s = mount.startsWith('/') ? mount : `/${mount}`;
    if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
    return s;
}

/**
 * Absolute path of the server (SSR) bundle. It is written to a sibling of the
 * statically-served client `outDir` (e.g. `.kusto/react` -> `.kusto/react-server`)
 * so the Node-side server code (and the manifest) is never reachable at a public URL. An `outDir`
 * inside `public/` breaks that promise; see `serverOutDir` and {@link isPublic}.
 */
function serverOutFileAbs(root: string, outDirRel: string, serverOutDir: string | undefined, dev: boolean): string {
    const clientDir = path.resolve(root, outDirRel);
    const dir = serverOutDir !== undefined
        ? path.resolve(root, serverOutDir)
        : path.resolve(path.dirname(clientDir), `${path.basename(clientDir)}-server`);
    return path.join(dev ? `${dir}-dev` : dir, 'server.cjs');
}

/** The file is inside the project's `public/` folder, which web servers and the framework publish. */
function isPublic(root: string, file: string): boolean {
    const rel = path.relative(path.resolve(root, 'public'), file);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function publicServerWarning(root: string, serverFile: string): string {
    const dir = path.relative(root, path.dirname(serverFile)).split(path.sep).join('/');
    return (
        `[kusto-react] The server bundle is written to "${dir}", inside public/, so anyone can download the server code of your pages. ` +
        `Set react({ serverOutDir: '.kusto/react-server' }) and delete "${dir}".`
    );
}

/** NODE_ENV values that mean "a developer's machine or a test run". */
const DEV_ENVIRONMENTS = ['development', 'dev', 'local', 'test'];

/** The build name closest to a mistyped one, if any is close enough to be worth suggesting. */
function closestPage(name: string, pages: string[]): string | undefined {
    const distance = (a: string, b: string): number => {
        let row = Array.from({ length: b.length + 1 }, (_, i) => i);
        for (let i = 1; i <= a.length; i++) {
            const next = [i];
            for (let j = 1; j <= b.length; j++) {
                next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
            }
            row = next;
        }
        return row[b.length];
    };
    const wanted = name.toLowerCase();
    let best: string | undefined;
    let bestDistance = Math.max(2, Math.floor(name.length / 4)) + 1;
    for (const page of pages) {
        const d = distance(wanted, page.toLowerCase());
        if (d < bestDistance) {
            best = page;
            bestDistance = d;
        }
    }
    return best;
}

/** Fallback logger for the rare case a request is served before onInit captured the framework log. */
const CONSOLE_LOG: KustoLog = {
    Info: (m) => console.info(m),
    Warn: (m, meta) => (meta === undefined ? console.warn(m) : console.warn(m, meta)),
    Error: (m, meta) => (meta === undefined ? console.error(m) : console.error(m, meta)),
};

/** What the server bundle exports. */
interface ServerRenderer {
    renderPage: RenderPage;
    /** Missing in a bundle that was built before 0.12. */
    streamPage?: StreamPage;
}

/** Require the built server bundle and return its exports, or `null` if unavailable. */
function loadServerRenderer(absFile: string, log: KustoLog): ServerRenderer | null {
    if (!fs.existsSync(absFile)) return null;
    try {
        const resolved = require.resolve(absFile);
        // Pick up a freshly rebuilt bundle, and let go of the old one: this module's `children`
        // would otherwise keep every rebuild's bundle in memory.
        const old = require.cache[resolved];
        if (old && module.children) module.children = module.children.filter((child) => child !== old);
        delete require.cache[resolved];
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(absFile);
        if (typeof mod.renderPage === 'function') return mod as ServerRenderer;
        log.Warn('[kusto-react] server bundle did not export renderPage; SSR will fall back to CSR');
        return null;
    } catch (error) {
        log.Warn('[kusto-react] server bundle could not be loaded; SSR will fall back to CSR', { error });
        return null;
    }
}

/** One `GET_REACT` call. */
interface PageRoute {
    ctx: KustoRouterContext;
    path: string;
    options?: ReactRouteOptions;
}

/** URL pattern of a page. The core sets `basePath` only after all route files have run. */
function patternOf({ ctx, path: sub }: PageRoute): string {
    const base = (ctx.basePath || '').replace(/\/+$/, '');
    return sub === '/' ? base || '/' : base + sub;
}

function checkedPath(value: unknown): string {
    if (value === undefined) return '/';
    if (typeof value !== 'string' || !value.startsWith('/')) {
        throw new Error(`[kusto-react] GET_REACT path must be a string starting with "/", e.g. "/:id" (got ${JSON.stringify(value)}).`);
    }
    return value;
}

/** The request comes from the browser runtime navigating client-side: it wants JSON, not a document. */
export function isClientNavigation(req: any): boolean {
    return req?.get?.(NAV_HEADER) === '1';
}

/** The page a navigation starts from, as sent by the runtime (see {@link FROM_HEADER}). */
function readFrom(req: any): { page: string; path: string } | null {
    const parts = String(req.get?.(FROM_HEADER) ?? '').split(' ');
    if (parts.length !== 2) return null;
    try {
        const [page, from] = parts.map(decodeURIComponent);
        return page && from.startsWith('/') ? { page, path: from } : null;
    } catch {
        return null;
    }
}

function refuseNavigation(res: any, status: number): void {
    res.set?.('Cache-Control', 'private, no-store');
    res.status(status).end();
}

/** Default CSP nonce source: `res.locals.cspNonce` (helmet convention). */
function defaultNonce(_req: unknown, res: { locals?: Record<string, unknown> }): string | undefined {
    const nonce = res?.locals?.cspNonce;
    return typeof nonce === 'string' && nonce ? nonce : undefined;
}

/**
 * React rendering extension for Express.js-Kusto.
 *
 * Activate it from `src/app/extensions/react.ts`:
 *   import { react } from '@expressjs-kusto/react';
 *   export default react();
 *
 * Then in any route file: `router.GET_REACT('Home')`.
 */
/** The extension object, plus `close()` to stop dev watching (graceful shutdown, tests). */
export type ReactExtension = KustoExtension & {
    /** Stop the dev file watcher and close live-reload streams. Safe to call any time. */
    close(): void;
    /**
     * Send a page from any handler, e.g. a 404 or maintenance page. A client-side navigation gets no
     * JSON but a refusal, so the browser loads the document (after a 404 for a URL no `GET_REACT` route
     * owns, a `<Link>` keeps the current page, see its own `<Routes>`). Rejects when the page cannot be sent.
     */
    render(req: any, res: any, page: string, options?: RenderOptions): Promise<void>;
    /** Id of the client build being served (changes with every deploy), `''` when there is none. */
    readonly build: string;
};

export function react(options: ReactExtensionOptions = {}): ReactExtension {
    const pagesDirRel = options.pagesDir ?? DEFAULTS.pagesDir;
    const mountPath = normalizeMount(options.mountPath ?? DEFAULTS.mountPath);
    const outDirRel = options.outDir ?? DEFAULTS.outDir;
    const defaultTitle = options.title ?? DEFAULTS.title;
    const headHtml = typeof options.head === 'string' ? options.head : undefined;
    const headTags = Array.isArray(options.head) ? options.head : undefined;
    if (headTags) renderTags(headTags); // an invalid tag fails at startup, not on every page
    const tailwindEnabled = options.tailwind ?? true;
    const cssEntryRel = options.cssEntry ?? DEFAULTS.cssEntry;
    const globalSsr = options.ssr ?? false;
    const streamTimeout = options.streamTimeout ?? DEFAULTS.streamTimeout;
    const splitting = options.splitting ?? true;
    const nonceOf = options.nonce ?? defaultNonce;
    if (options.serverOutDir !== undefined) {
        const rel = path.relative(path.resolve(outDirRel), path.resolve(options.serverOutDir));
        if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
            throw new Error(`[kusto-react] serverOutDir "${options.serverOutDir}" is inside outDir "${outDirRel}", which is served publicly. Choose a folder outside it.`);
        }
    }
    const navigation: NavigationSettings = {
        prefetch: options.navigation?.prefetch ?? DEFAULT_NAVIGATION.prefetch,
        prefetchTtl: Math.max(0, options.navigation?.prefetchTtl ?? DEFAULT_NAVIGATION.prefetchTtl),
        anchors: options.navigation?.anchors ?? DEFAULT_NAVIGATION.anchors,
    };

    // 'prod' counts as production in the framework core too.
    const isProduction = (): boolean =>
        options.production ?? (process.env.NODE_ENV === 'production' || process.env.NODE_ENV === 'prod');
    // Dev builds go to their own folders (`<outDir>-dev`), so starting the app without
    // NODE_ENV=production can never replace or delete a production build.
    let devBuild = false;
    const appDirAbs = (): string => path.resolve(process.cwd(), 'src', 'app');
    const pagesDirAbs = (): string => path.resolve(appDirAbs(), pagesDirRel);
    const clientDirAbs = (): string => path.resolve(process.cwd(), devBuild ? `${outDirRel.replace(/[\\/]+$/, '')}-dev` : outDirRel);
    const serverFileAbs = (): string => serverOutFileAbs(process.cwd(), outDirRel, options.serverOutDir, devBuild);
    const appFileAbs = (appDir: string): string | undefined => (options.app === undefined ? undefined : path.resolve(appDir, options.app));
    const publicEnvValues = (): Record<string, string> => {
        const out: Record<string, string> = {};
        for (const name of options.publicEnv ?? []) {
            const value = process.env[name];
            if (value !== undefined) out[name] = value;
        }
        return out;
    };
    const cssEntryAbs = (): string => path.resolve(appDirAbs(), cssEntryRel);
    const assetUrl = (rel: string): string => `${mountPath}/${rel}`;

    let extLog: KustoLog | null = null;
    const log = (): KustoLog => extLog ?? CONSOLE_LOG;

    // SSR renderer, loaded LAZILY: only the first request that actually needs SSR require()s it,
    // so a project that never uses SSR never executes page code on the Node side. A dev rebuild
    // resets it to pick up the new bundle.
    let serverRender: ServerRenderer | null = null;
    let serverRenderLoaded = false;
    const getServerRender = (): ServerRenderer | null => {
        if (!serverRenderLoaded) {
            serverRenderLoaded = true;
            serverRender = loadServerRenderer(serverFileAbs(), log());
        }
        return serverRender;
    };

    // Client manifest: set by the dev build, else read once from disk (production).
    let manifest: ClientManifest | null = null;
    let manifestLoaded = false;
    let missingManifestLogged = false;
    const getManifest = (): ClientManifest | null => {
        if (!manifestLoaded) {
            manifestLoaded = true;
            manifest = readManifest(manifestFileFor(serverFileAbs()));
        }
        if (!manifest && !missingManifestLogged) {
            missingManifestLogged = true;
            log().Error(
                `[kusto-react] no client build found (${path.relative(process.cwd(), manifestFileFor(serverFileAbs()))}); pages render without their scripts. Run the production build (npx kusto extensions build --production).`,
            );
        }
        return manifest;
    };
    const setManifest = (m: ClientManifest | null): void => {
        manifest = m;
        manifestLoaded = true;
        missingManifestLogged = false;
    };

    /**
     * Dev or production for this process. NODE_ENV decides, except that an environment which is
     * clearly deployed (an unknown name such as `staging`, or no page sources on the machine) serves
     * the production build it has, instead of building and publishing a dev build with source maps.
     */
    const decideMode = (log: KustoLog): 'production' | 'development' => {
        if (isProduction()) return 'production';
        if (options.production === false) return 'development';
        const env = process.env.NODE_ENV;
        const noSources = !fs.existsSync(pagesDirAbs());
        if (env === 'development' && !noSources) return 'development';
        const shown = env ? `NODE_ENV is "${env}"` : 'NODE_ENV is not set';
        const deployed = !!env && !DEV_ENVIRONMENTS.includes(env);
        if (readManifest(manifestFileFor(serverFileAbs()))?.mode !== 'production') {
            if (deployed) log.Warn(`[kusto-react] ${shown}: running in dev mode (source maps are public). Build with npx kusto extensions build --production and set NODE_ENV=production for a deployed server.`);
            return 'development';
        }
        if (deployed || noSources) {
            log.Warn(`[kusto-react] ${shown}, but a production build exists: serving it. Set NODE_ENV=production here, or react({ production: false }) for a dev build.`);
            return 'production';
        }
        if (!env) {
            log.Warn(`[kusto-react] ${shown}: running in dev mode (unminified code and source maps are public). On a server, set NODE_ENV=production to serve the production build.`);
        }
        return 'development';
    };

    /** What is wrong with a page name, or `null` if the build has it (or there is nothing to check against). */
    const unknownPage = (component: string): string | null => {
        // Names starting with "__" are internal registrations of the app (probes), not pages.
        if (!manifest || component.startsWith('__')) return null;
        const known = Object.keys(manifest.pages);
        if (known.length === 0 || known.includes(component)) return null;
        const suggestion = closestPage(component, known);
        return (
            'there is no such page in the build' +
            (suggestion ? `. Did you mean "${suggestion}"?` : `. A page is a file under ${pagesDirRel}/ with a default export.`)
        );
    };

    // Page names are checked while the route files load, i.e. before the first page is served.
    let serving = false;
    const checkPageName = (component: string): void => {
        if (serving || !manifestLoaded) return;
        const problem = unknownPage(component);
        if (problem) log().Error(`[kusto-react] GET_REACT("${component}"): ${problem}`);
    };

    let devHub: DevReloadHub | null = null;
    const pageEntries: PageRoute[] = [];
    const patterns = (keep: (entry: PageRoute) => boolean): string[] => [...new Set(pageEntries.filter(keep).map(patternOf))];
    // URL patterns sent to the browser so prefetch / anchor interception only ever touch page URLs
    // (never an arbitrary link such as /logout). Pages that need a document are left out.
    const pageRoutes = (): string[] => patterns((entry) => ruleOf(entry) !== false);
    // Never requested in advance: props() must only run for a real visit.
    const noPrefetchRoutes = (): string[] => patterns((entry) => entry.options?.prefetch === false || ruleOf(entry) === false);
    let stopWatching: (() => void) | null = null;
    const close = (): void => {
        stopWatching?.();
        stopWatching = null;
        devHub?.close();
        devHub = null;
    };

    const pageCss = (m: ClientManifest, page: string): string[] => (m.pages[page]?.css ?? []).map(assetUrl);

    /** The build id, without the "no build" error {@link getManifest} logs. */
    const buildId = (): string => {
        if (!manifestLoaded) {
            manifestLoaded = true;
            manifest = readManifest(manifestFileFor(serverFileAbs()));
        }
        return manifest?.build ?? '';
    };

    const ruleOf = (entry: PageRoute): ClientNavigationRule => entry.options?.clientNavigation ?? options.clientNavigation ?? true;

    const navigationAllowed = (entry: PageRoute, page: PageRequest): boolean => {
        const rule = ruleOf(entry);
        const from = readFrom(page.req);
        // reload(): new props for the page on screen, not a navigation.
        if (page.req.get?.(RELOAD_HEADER) === '1' && from?.page === page.page) return true;
        if (typeof rule !== 'function') return rule;
        return rule({ req: page.req, from, to: { page: page.page, url: page.req.originalUrl ?? '/' } });
    };

    /** How often `onError` ran for a response, and whether it is running now. */
    const reports = new WeakMap<object, { count: number; running: boolean }>();
    /**
     * Report a failure to `onError`, which may throw another error. Resolves to whether it answered.
     * Not for a failure while `onError` itself is answering (its error page fails too), or it would be
     * called forever.
     */
    const report = async (error: unknown, page: PageRequest, phase: ReactErrorContext['phase']): Promise<boolean> => {
        const { res } = page;
        const state = reports.get(res) ?? { count: 0, running: false };
        if (!options.onError || state.running || state.count >= 5) return false;
        reports.set(res, state);
        // Headers sent before this point were not sent by onError: the error must still reach the app.
        const sent = res.headersSent;
        state.count++;
        state.running = true;
        let answered: unknown;
        try {
            answered = await options.onError(error, { ...page, phase });
        } finally {
            state.running = false;
        }
        return answered === true || (!sent && !!res.headersSent);
    };

    /** Run one step of a request; `null` when `onError` answered for its failure. */
    const guarded = async <T>(page: PageRequest, phase: ReactErrorContext['phase'], step: () => Promise<T>): Promise<T | null> => {
        try {
            return await step();
        } catch (error) {
            if (await report(error, page, phase)) return null;
            throw error;
        }
    };

    /**
     * The page is on its way: tell `onError` what failed in it when the answer is over. Not earlier: it may
     * answer too, as for a page that failed, and would cut this one off.
     */
    const reportParts = (page: PageRequest, deferred: Deferred | null, rendering: PageRender | null): void => {
        const { onError } = options;
        if (!onError || !(deferred || rendering)) return;
        const tell = (error: unknown, what: Pick<ReactErrorContext, 'phase' | 'prop'>): void => {
            (async () => onError(error, { ...page, ...what }))().catch((thrown) => {
                if (thrown !== error) log().Warn('[kusto-react] onError failed for a part of a page that was sent already', { error: thrown });
            });
        };
        page.res.once('close', () => {
            deferred?.onFailure((prop, error) => tell(error, { phase: 'props', prop }));
            rendering?.onFailure((error) => tell(error, { phase: 'render' }));
        });
    };

    /** Headers every answer of a page carries, set before app code so that redirects and errors inherit them. */
    const prepareResponse = (req: Request, res: Response): void => {
        // The same URL answers with HTML (document load) or JSON (client-side navigation),
        // so caches must key on the navigation header.
        res.vary?.(NAV_HEADER);
        // A page can be personal, so by default only the browser may keep it, and must ask again.
        // props() has the last word. A stricter value from the app's middleware stays; an app-wide
        // `public, max-age` is meant for other responses.
        if (!/\b(no-store|private)\b/i.test(String(res.get?.('Cache-Control') ?? ''))) {
            res.set?.('Cache-Control', isClientNavigation(req) ? 'private, no-store' : 'private, no-cache');
        }
    };

    interface PageAnswer {
        /** As the app gave them, with their promises. */
        props: Record<string, unknown>;
        /** `props` again, when there are promises among them. */
        deferred: Deferred | null;
        title: string;
        status: number;
        ssr?: boolean | 'stream';
        document?: DocumentHook;
        ephemeral?: boolean;
    }

    /** Send a page as JSON, for a client-side navigation. */
    const sendPayload = async (page: PageRequest, { props, deferred, title, status }: PageAnswer): Promise<void> => {
        const { res, page: component } = page;
        const m = getManifest();
        const values = await deferred?.all();
        if (res.headersSent || res.destroyed) return;
        const payload: NavPayload = {
            __kusto: 1,
            build: m?.build ?? '',
            page: component,
            props: deferred?.props ?? props,
            ...(values ? { deferred: values } : {}),
            title,
            css: m ? pageCss(m, component) : [],
        };
        res.set?.('Cache-Control', 'private, no-store');
        const before = res.statusCode;
        try {
            res.status(status).json(payload);
        } catch (error) {
            if (!res.headersSent) res.statusCode = before; // props that are no JSON (BigInt, cycles)
            throw error;
        }
        reportParts(page, deferred, null);
    };

    /**
     * Render a page on the server. With `stream` it is ready as soon as it can be shown, else when every
     * value is there.
     */
    const renderOnServer = async (
        renderer: ServerRenderer,
        { req, res, page: component }: PageRequest,
        { props, deferred }: PageAnswer,
        env: Record<string, string>,
        stream: boolean,
    ): Promise<PageRender | string> => {
        const url = req.originalUrl ?? '/';
        // Render from the same JSON-serialized props the client will hydrate from,
        // so non-JSON-safe values (Date, undefined, ...) don't cause hydration mismatches.
        const pageProps = () => ({ ...toSerializableProps(deferred?.props ?? props), ...deferred?.promises() });
        const { renderPage, streamPage } = renderer;
        if (!stream || !streamPage) {
            await deferred?.all();
            return renderPage(component, pageProps(), url, env);
        }
        // A promise needs a moment, also when its value is there (from a cache).
        if (deferred?.waiting) await new Promise((resolve) => setImmediate(resolve));
        const nonce = nonceOf(req, res) || randomBytes(16).toString('base64');
        const rendering = new PageRender((opts) => streamPage(component, pageProps(), url, env, opts), { nonce, timeout: streamTimeout });
        res.once('close', () => rendering.stop()); // before React listens to it: a visitor who leaves is no error
        await rendering.shell;
        rendering.onFailure((error) => log().Warn(`[kusto-react] a part of page "${component}" could not be rendered on the server; the browser renders it`, { error }));
        return rendering;
    };

    /** Send a page as a document. */
    const sendDocument = async (page: PageRequest, answer: PageAnswer): Promise<void> => {
        const { req, res, page: component } = page;
        const { title, status, deferred } = answer;
        const m = getManifest();
        const env = publicEnvValues();
        const mode = answer.ssr ?? globalSsr;
        const renderer = mode ? getServerRender() : null;
        let rendered: PageRender | string | undefined;
        if (renderer) {
            try {
                rendered = await renderOnServer(renderer, page, answer, env, mode === 'stream');
            } catch (error) {
                if (res.destroyed) return;
                log().Warn(`[kusto-react] SSR render failed for page "${component}"; falling back to CSR`, { error });
                if (await report(error, page, 'render')) return;
            }
        }
        const rendering = rendered instanceof PageRender ? rendered : null;
        const html = await guarded(page, 'document', async (): Promise<string | ShellHtml | null> => {
            const ctx: DocumentContext = { ...page, props: answer.props, title, status };
            const site: DocumentParts = { head: headTags };
            const merged = mergeParts(site, await options.document?.(ctx), await answer.document?.(ctx));
            // Late parts are put in place by scripts, and programs do not wait for them.
            if (!rendering || isCrawler(req) || scriptsForbidden(res)) await Promise.all([rendering?.all, deferred?.all()]);
            if (res.headersSent || res.destroyed) return null;
            const preload = m ? [...new Set([...m.entryImports, ...(m.pages[component]?.js ?? [])])].map(assetUrl) : [];
            const shell: ShellParams = {
                page: component,
                props: deferred?.props ?? answer.props,
                deferred: deferred?.results(),
                clientSrc: m ? assetUrl(m.entry) : undefined,
                cssSrc: m ? m.css.map(assetUrl) : [],
                pageCss: m ? pageCss(m, component) : [],
                routes: pageRoutes(),
                noPrefetch: noPrefetchRoutes(),
                preload,
                title,
                lang: options.lang,
                head: headHtml,
                parts: merged,
                nonce: nonceOf(req, res),
                build: m?.build,
                navigation,
                env,
                ephemeral: answer.ephemeral,
                devEvents: devHub ? `${mountPath}${DEV_EVENTS_PATH}` : undefined,
            };
            if (rendering && (!rendering.complete || deferred?.waiting)) return renderShellParts({ ...shell, stream: { nonce: rendering.nonce, timeout: streamTimeout } });
            return renderShell({ ...shell, ssrHtml: rendered instanceof PageRender ? rendered.markup() : rendered });
        });
        if (html === null) return;
        if (typeof html === 'string' || !rendering) {
            // React 19.2 puts a script in a whole page too, when a part has a stylesheet of its own.
            if (rendering && String(html).includes(`<script nonce="${rendering.nonce}"`)) allowNonce(res, rendering.nonce);
            res.status(status).type('html').send(html);
            reportParts(page, deferred, rendering);
            return;
        }
        allowNonce(res, rendering.nonce);
        res.set('X-Accel-Buffering', 'no'); // nginx would keep the pieces until the page is complete
        res.status(status).type('html');
        reportParts(page, deferred, rendering);
        if (req.method === 'HEAD') res.end();
        else await sendInPieces(res, rendering, html, deferred);
    };

    /** Send a page: as JSON for a client-side navigation, else as a document. */
    const send = async (page: PageRequest, answer: PageAnswer): Promise<void> => {
        const { req, res, page: component } = page;
        const { deferred } = answer;
        if (res.destroyed) return; // the visitor left while props() ran
        res.set?.('X-Content-Type-Options', 'nosniff');
        if (deferred) {
            const problem = (name: string): string => `[kusto-react] the promise "${name}" among the props of page "${component}" failed; the page shows an error in its place`;
            deferred.onFailure((name, error) => log().Error(problem(name), { error }));
            res.once('close', () => deferred.abandon());
        }
        await (isClientNavigation(req) ? sendPayload(page, answer) : sendDocument(page, answer));
    };

    const reportedPages = new Set<string>();
    const render = async (req: any, res: any, component: string, opts: RenderOptions = {}): Promise<void> => {
        const props = opts.props ?? {};
        const deferred = Deferred.from(props, streamTimeout); // at once, as in GET_REACT
        const status = opts.status ?? 200;
        prepareResponse(req, res);
        if (isClientNavigation(req)) {
            // This page belongs to no route, so the browser loads the document (or, on a 404, may keep
            // the page whose own <Routes> own the URL).
            refuseNavigation(res, status >= 400 ? status : DOCUMENT_ONLY_STATUS);
            return;
        }
        const problem = getManifest() ? unknownPage(component) : null;
        if (problem && !reportedPages.has(component)) {
            reportedPages.add(component);
            log().Error(`[kusto-react] render("${component}"): ${problem}`);
        }
        const page: PageRequest = { req, res, page: component, route: null, build: buildId() };
        await send(page, { props, deferred, title: opts.title ?? defaultTitle, status, ssr: opts.ssr, document: opts.document });
    };

    return {
        name: '@expressjs-kusto/react',
        version: '0.11.0',
        close,
        render,
        get build(): string {
            return buildId();
        },

        routerMethods: {
            GET_REACT(ctx: KustoRouterContext, component: string, routeOptions?: ReactRouteOptions): void {
                if (!component || typeof component !== 'string') {
                    throw new Error('[kusto-react] GET_REACT requires a page component name, e.g. GET_REACT("Home").');
                }
                const routePath = checkedPath(routeOptions?.path);
                checkPageName(component);
                const entry: PageRoute = { ctx, path: routePath, options: routeOptions };
                pageEntries.push(entry);
                const serve = async (req: Request, res: Response, services: unknown[]): Promise<void> => {
                    serving = true;
                    const page: PageRequest = { req, res, page: component, route: patternOf(entry), build: buildId() };
                    prepareResponse(req, res);
                    if (isClientNavigation(req) && !navigationAllowed(entry, page)) {
                        refuseNavigation(res, DOCUMENT_ONLY_STATUS);
                        return;
                    }
                    // Set first, so props() can choose any status, also the one the response already had.
                    const before = res.statusCode;
                    const initial = routeOptions?.status ?? 200;
                    res.statusCode = initial;
                    const own = routeOptions?.props;
                    const result = await guarded(page, 'props', async () => {
                        try {
                            const props = (typeof own === 'function' ? await own(req, res, services[0], services[1], services[2]) : own) ?? {};
                            // At once: a promise that fails while nobody listens is an unhandled rejection.
                            const deferred = Deferred.from(props, streamTimeout);
                            // props() answered by itself, e.g. res.redirect('/login'): nothing left to send.
                            if (res.headersSent) return null;
                            const title = routeOptions?.title;
                            return { props, deferred, title: typeof title === 'function' ? String(title(props, req) ?? '') : (title ?? defaultTitle) };
                        } catch (error) {
                            // Ours, not one props() chose: `res.status(404); throw ...` is for the error handler.
                            if (!res.headersSent && res.statusCode === initial) res.statusCode = before;
                            throw error;
                        }
                    });
                    if (!result) return;
                    const status = res.statusCode ?? initial;
                    // The page's status is sent with the page. A failure before that must not carry it.
                    res.statusCode = before;
                    await send(page, {
                        ...result,
                        status,
                        ssr: routeOptions?.ssr,
                        document: routeOptions?.document,
                        ephemeral: ruleOf(entry) === false,
                    });
                };
                ctx.router.get(routePath, (req: Request, res: Response, next: NextFunction) => {
                    if (typeof routeOptions?.props !== 'function' || typeof ctx.wrapHandler !== 'function') {
                        serve(req, res, []).catch(next);
                        return;
                    }
                    // The framework's wrapper supplies the injected modules, repositories and databases.
                    // Errors are caught here, so they reach next() whatever the wrapper does with them.
                    const handler = ctx.wrapHandler((_req: unknown, _res: unknown, ...services: unknown[]) =>
                        // A wrapper that only passes the handler through calls it with (req, res, next).
                        serve(req, res, services[0] === next ? [] : services).catch(next),
                    );
                    handler(req, res, next);
                });
                // This is an HTML page route, not a JSON API. Declaring contentType: 'html'
                // makes the framework document it as a text/html page route (no response
                // schema needed); the docs flexibly recognize it as an extension-added route.
                ctx.registerDocumentation('GET', routePath, {
                    summary: routeOptions?.summary ?? `React page: ${component}`,
                    contentType: 'html',
                });
            },
        },

        async onInit(ctx: KustoExtensionInitContext): Promise<void> {
            extLog = ctx.log;
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const express = require('express');
            // onInit may run more than once: forget the last run and look for a production build first.
            devBuild = false;
            manifest = null;
            manifestLoaded = false;
            missingManifestLogged = false;
            serverRenderLoaded = false;
            devBuild = decideMode(ctx.log) === 'development';
            const paths = {
                pagesDir: pagesDirAbs(),
                clientDir: clientDirAbs(),
                serverFile: serverFileAbs(),
                cssEntry: tailwindEnabled ? cssEntryAbs() : null,
                publicPath: mountPath,
                appDir: appDirAbs(),
                serverOnly: options.serverOnly,
                appFile: appFileAbs(appDirAbs()),
                configure: options.esbuild,
            };
            if (isPublic(process.cwd(), paths.serverFile)) ctx.log.Error(publicServerWarning(process.cwd(), paths.serverFile));

            if (devBuild) {
                let bundleInputs = new Set<string>();
                const onInputs = (files: string[]): void => {
                    bundleInputs = new Set(files.map((f) => path.resolve(f)));
                };
                // Dev: build on boot so pages render with no separate build step. Failures degrade
                // gracefully (and drop stale output so old code is never served).
                setManifest(await buildAssets({ ...paths, production: false, splitting, log: ctx.log, onClientError: 'drop', onInputs }));
                serverRenderLoaded = false;

                if (options.watch ?? true) {
                    const hub = new DevReloadHub();
                    ctx.app.use(`${mountPath}${DEV_EVENTS_PATH}`, hub.handler);
                    close(); // a repeated onInit must not leave a second watcher behind
                    devHub = hub;
                    // Watch src/app (pages import components from outside the pages dir) but rebuild
                    // only for files the bundle is made of, anything under the pages dir (new pages)
                    // and the Tailwind entry. Edits to route/server files don't rebuild the client.
                    const inside = (dir: string, p: string): boolean => {
                        const rel = path.relative(dir, p);
                        return !rel.startsWith('..') && !path.isAbsolute(rel);
                    };
                    stopWatching = watchSources({
                        dirs: [appDirAbs(), paths.pagesDir],
                        files: paths.cssEntry ? [paths.cssEntry] : [],
                        filter: (p) =>
                            inside(paths.pagesDir, p) || p === paths.cssEntry || p === paths.appFile || bundleInputs.has(path.resolve(p)),
                        log: ctx.log,
                        onChange: async () => {
                            try {
                                setManifest(await buildAssets({ ...paths, production: false, splitting, log: ctx.log, onClientError: 'keep', onInputs }));
                                serverRenderLoaded = false; // next SSR request loads the new bundle
                                hub.buildSucceeded();
                            } catch (error) {
                                hub.buildFailed(formatBuildError(error));
                            }
                        },
                    });
                    ctx.log.Info('React dev: watching pages for changes (live reload on)');
                }
            } else {
                // Load now so a missing build is reported at boot, not on first request.
                if (getManifest()?.mode === 'development') {
                    ctx.log.Warn('[kusto-react] serving a development build in production: its source maps are public. Rebuild with npx kusto extensions build --production.');
                }
            }

            // The server renderer is loaded lazily on the first SSR request (see getServerRender),
            // so a CSR-only project never require()s page code on the Node side. When SSR is enabled
            // globally but no bundle exists, surface it once so a misconfigured deploy is observable.
            if (globalSsr && !fs.existsSync(paths.serverFile)) {
                ctx.log.Warn(`[kusto-react] ssr is enabled but no server bundle was found at ${paths.serverFile}; SSR requests will fall back to CSR. Did the production build run?`);
            }

            ctx.app.use(mountPath, express.static(paths.clientDir, {
                index: false,
                dotfiles: 'ignore',
                // Content-hashed names never change content: cache them for a year. Anything else
                // (there should be nothing) must be revalidated.
                setHeaders: (res: Response, file: string) => {
                    res.setHeader('X-Content-Type-Options', 'nosniff');
                    res.setHeader(
                        'Cache-Control',
                        HASHED_ASSET.test(path.basename(file)) ? 'public, max-age=31536000, immutable' : 'no-cache',
                    );
                },
            }));
            ctx.log.Info(`React assets served at ${mountPath}`);
        },

        async onBuild(ctx: KustoExtensionBuildContext): Promise<void> {
            const pagesDir = path.resolve(ctx.appDir, pagesDirRel);
            if (!fs.existsSync(pagesDir)) {
                if (options.pagesDir !== undefined) {
                    throw new Error(`[kusto-react] pagesDir "${options.pagesDir}" does not exist (${path.relative(ctx.rootDir, pagesDir)}).`);
                }
                ctx.log.Warn(`React pages directory not found (${path.relative(ctx.rootDir, pagesDir)}); nothing to build.`);
                return;
            }
            // Fail-fast: a broken page or stylesheet must fail the build, and so must a broken server
            // bundle when every page relies on SSR. With per-route SSR it is only logged.
            const serverFile = serverOutFileAbs(ctx.rootDir, outDirRel, options.serverOutDir, false);
            if (isPublic(ctx.rootDir, serverFile)) ctx.log.Error(publicServerWarning(ctx.rootDir, serverFile));
            const result = await buildAssets({
                pagesDir,
                clientDir: path.resolve(ctx.rootDir, outDirRel),
                serverFile,
                cssEntry: tailwindEnabled ? path.resolve(ctx.appDir, cssEntryRel) : null,
                publicPath: mountPath,
                // The server treats NODE_ENV=prod as production, so its build must be one too.
                production: ctx.isProduction || isProduction(),
                splitting,
                log: ctx.log,
                onClientError: 'throw',
                requireServer: !!globalSsr,
                appDir: ctx.appDir,
                serverOnly: options.serverOnly,
                appFile: appFileAbs(ctx.appDir),
                configure: options.esbuild,
            });
            if (result) ctx.log.Info(`React build ${result.build}: ${Object.keys(result.pages).length} page chunk(s), entry ${result.entry}`);
        },
    };
}
