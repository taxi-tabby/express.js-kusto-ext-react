import * as path from 'path';
import * as fs from 'fs';
import type { Request, Response, NextFunction } from 'express';
import type {
    KustoExtension,
    KustoRouterContext,
    KustoExtensionInitContext,
    KustoExtensionBuildContext,
    ReactExtensionOptions,
    ReactRouteOptions,
    KustoLog,
} from './types';
import { renderShell, toSerializableProps, DEFAULT_NAVIGATION } from './shell';
import type { RenderPage } from './serverBundle';
import { NAV_HEADER } from './constants';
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
 * so the Node-side server code (and the manifest) is never reachable at a public URL.
 */
function serverOutFileAbs(root: string, outDirRel: string): string {
    const clientDir = path.resolve(root, outDirRel);
    return path.resolve(path.dirname(clientDir), `${path.basename(clientDir)}-server`, 'server.cjs');
}

/** Fallback logger for the rare case a request is served before onInit captured the framework log. */
const CONSOLE_LOG: KustoLog = {
    Info: (m) => console.info(m),
    Warn: (m, meta) => (meta === undefined ? console.warn(m) : console.warn(m, meta)),
    Error: (m, meta) => (meta === undefined ? console.error(m) : console.error(m, meta)),
};

/** Require the built server bundle and return its `renderPage` export, or `null` if unavailable. */
function loadServerRenderer(absFile: string, log: KustoLog): RenderPage | null {
    if (!fs.existsSync(absFile)) return null;
    try {
        const resolved = require.resolve(absFile);
        delete require.cache[resolved]; // pick up a freshly rebuilt bundle
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const mod = require(absFile);
        if (typeof mod.renderPage === 'function') return mod.renderPage as RenderPage;
        log.Warn('[kusto-react] server bundle did not export renderPage; SSR will fall back to CSR');
        return null;
    } catch (error) {
        log.Warn('[kusto-react] server bundle could not be loaded; SSR will fall back to CSR', { error });
        return null;
    }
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
};

export function react(options: ReactExtensionOptions = {}): ReactExtension {
    const pagesDirRel = options.pagesDir ?? DEFAULTS.pagesDir;
    const mountPath = normalizeMount(options.mountPath ?? DEFAULTS.mountPath);
    const outDirRel = options.outDir ?? DEFAULTS.outDir;
    const defaultTitle = options.title ?? DEFAULTS.title;
    const head = options.head;
    const tailwindEnabled = options.tailwind ?? true;
    const cssEntryRel = options.cssEntry ?? DEFAULTS.cssEntry;
    const globalSsr = options.ssr ?? false;
    const splitting = options.splitting ?? true;
    const nonceOf = options.nonce ?? defaultNonce;
    const navigation: NavigationSettings = {
        prefetch: options.navigation?.prefetch ?? DEFAULT_NAVIGATION.prefetch,
        prefetchTtl: Math.max(0, options.navigation?.prefetchTtl ?? DEFAULT_NAVIGATION.prefetchTtl),
        anchors: options.navigation?.anchors ?? DEFAULT_NAVIGATION.anchors,
    };

    const isProduction = (): boolean => options.production ?? process.env.NODE_ENV === 'production';
    const appDirAbs = (): string => path.resolve(process.cwd(), 'src', 'app');
    const pagesDirAbs = (): string => path.resolve(appDirAbs(), pagesDirRel);
    const clientDirAbs = (): string => path.resolve(process.cwd(), outDirRel);
    const serverFileAbs = (): string => serverOutFileAbs(process.cwd(), outDirRel);
    const cssEntryAbs = (): string => path.resolve(appDirAbs(), cssEntryRel);
    const assetUrl = (rel: string): string => `${mountPath}/${rel}`;

    let extLog: KustoLog | null = null;
    const log = (): KustoLog => extLog ?? CONSOLE_LOG;

    // SSR renderer, loaded LAZILY: only the first request that actually needs SSR require()s it,
    // so a project that never uses SSR never executes page code on the Node side. A dev rebuild
    // resets it to pick up the new bundle.
    let serverRender: RenderPage | null = null;
    let serverRenderLoaded = false;
    const getServerRender = (): RenderPage | null => {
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

    let devHub: DevReloadHub | null = null;
    // Router context of every GET_REACT route. The core sets `basePath` only after all route modules
    // have run, so it is still '' inside GET_REACT and must be read when a page is served.
    const pageContexts = new Set<KustoRouterContext>();
    // URL patterns of those routes, sent to the browser so prefetch / anchor interception
    // only ever touch page URLs (never an arbitrary link such as /logout).
    const pageRoutes = (): string[] => [...new Set([...pageContexts].map((ctx) => ctx.basePath || '/'))];
    let stopWatching: (() => void) | null = null;
    const close = (): void => {
        stopWatching?.();
        stopWatching = null;
        devHub?.close();
        devHub = null;
    };

    const pageCss = (m: ClientManifest, page: string): string[] => (m.pages[page]?.css ?? []).map(assetUrl);

    return {
        name: '@expressjs-kusto/react',
        version: '0.9.2',
        close,

        routerMethods: {
            GET_REACT(ctx: KustoRouterContext, component: string, routeOptions?: ReactRouteOptions): void {
                if (!component || typeof component !== 'string') {
                    throw new Error('[kusto-react] GET_REACT requires a page component name, e.g. GET_REACT("Home").');
                }
                const effectiveSsr = routeOptions?.ssr ?? globalSsr;
                pageContexts.add(ctx);
                const serveShell = async (req: Request, res: Response): Promise<void> => {
                    const props = typeof routeOptions?.props === 'function'
                        ? await routeOptions.props(req)
                        : (routeOptions?.props ?? {});
                    const title = routeOptions?.title ?? defaultTitle;
                    const m = getManifest();
                    // The same URL answers with HTML (document load) or JSON (client-side navigation),
                    // so caches must key on the navigation header.
                    res.vary?.(NAV_HEADER);
                    res.set?.('X-Content-Type-Options', 'nosniff');
                    if (req.get?.(NAV_HEADER) === '1') {
                        const payload: NavPayload = {
                            __kusto: 1,
                            build: m?.build ?? '',
                            page: component,
                            props: props as Record<string, unknown>,
                            title,
                            css: m ? pageCss(m, component) : [],
                        };
                        res.set?.('Cache-Control', 'private, no-store');
                        res.status(200).json(payload);
                        return;
                    }
                    let ssrHtml: string | undefined;
                    if (effectiveSsr) {
                        const render = getServerRender();
                        if (render) {
                            try {
                                // Render from the same JSON-serialized props the client will hydrate from,
                                // so non-JSON-safe values (Date, undefined, ...) don't cause hydration mismatches.
                                const renderProps = toSerializableProps(props as Record<string, unknown>);
                                ssrHtml = render(component, renderProps, req.originalUrl ?? '/');
                            } catch (error) {
                                log().Warn(`[kusto-react] SSR render failed for page "${component}"; falling back to CSR`, { error });
                                ssrHtml = undefined;
                            }
                        }
                    }
                    const preload = m ? [...new Set([...m.entryImports, ...(m.pages[component]?.js ?? [])])].map(assetUrl) : [];
                    res.set?.('Cache-Control', 'no-cache');
                    res.status(200).type('html').send(renderShell({
                        page: component,
                        props,
                        clientSrc: m ? assetUrl(m.entry) : undefined,
                        cssSrc: m ? m.css.map(assetUrl) : [],
                        pageCss: m ? pageCss(m, component) : [],
                        routes: pageRoutes(),
                        preload,
                        title,
                        lang: options.lang,
                        head,
                        ssrHtml,
                        nonce: nonceOf(req, res),
                        build: m?.build,
                        navigation,
                        devEvents: devHub ? `${mountPath}${DEV_EVENTS_PATH}` : undefined,
                    }));
                };
                ctx.router.get('/', (req: Request, res: Response, next: NextFunction) => {
                    serveShell(req, res).catch(next);
                });
                // This is an HTML page route, not a JSON API. Declaring contentType: 'html'
                // makes the framework document it as a text/html page route (no response
                // schema needed); the docs flexibly recognize it as an extension-added route.
                ctx.registerDocumentation('GET', '/', {
                    summary: routeOptions?.summary ?? `React page: ${component}`,
                    contentType: 'html',
                });
            },
        },

        async onInit(ctx: KustoExtensionInitContext): Promise<void> {
            extLog = ctx.log;
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const express = require('express');
            const paths = {
                pagesDir: pagesDirAbs(),
                clientDir: clientDirAbs(),
                serverFile: serverFileAbs(),
                cssEntry: tailwindEnabled ? cssEntryAbs() : null,
                publicPath: mountPath,
            };

            if (!isProduction()) {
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
                            inside(paths.pagesDir, p) || p === paths.cssEntry || bundleInputs.has(path.resolve(p)),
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
                getManifest(); // load now so a missing build is reported at boot, not on first request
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
                ctx.log.Warn(`React pages directory not found (${path.relative(ctx.rootDir, pagesDir)}); nothing to build.`);
                return;
            }
            // Fail-fast on the client bundle (a broken page must fail the build); the server bundle
            // and Tailwind degrade gracefully inside buildAssets.
            const result = await buildAssets({
                pagesDir,
                clientDir: path.resolve(ctx.rootDir, outDirRel),
                serverFile: serverOutFileAbs(ctx.rootDir, outDirRel),
                cssEntry: tailwindEnabled ? path.resolve(ctx.appDir, cssEntryRel) : null,
                publicPath: mountPath,
                production: ctx.isProduction,
                splitting,
                log: ctx.log,
                onClientError: 'throw',
            });
            if (result) ctx.log.Info(`React build ${result.build}: ${Object.keys(result.pages).length} page chunk(s), entry ${result.entry}`);
        },
    };
}
