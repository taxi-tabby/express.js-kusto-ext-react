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

/** Require the built server bundle and return its `renderPage` export, or `null` if unavailable. */
function loadServerRenderer(absFile: string, log: KustoLog): RenderPage | null {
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

    // Page names are checked while the route files load, i.e. before the first page is served.
    let serving = false;
    const checkPageName = (component: string): void => {
        // Names starting with "__" are internal registrations of the app (probes), not pages.
        if (serving || !manifestLoaded || !manifest || component.startsWith('__')) return;
        const known = Object.keys(manifest.pages);
        if (known.length === 0 || known.includes(component)) return;
        const suggestion = closestPage(component, known);
        log().Error(
            `[kusto-react] GET_REACT("${component}"): there is no such page in the build` +
                (suggestion ? `. Did you mean "${suggestion}"?` : `. A page is a file under ${pagesDirRel}/ with a default export.`),
        );
    };

    let devHub: DevReloadHub | null = null;
    // Router context of every GET_REACT route. The core sets `basePath` only after all route modules
    // have run, so it is still '' inside GET_REACT and must be read when a page is served.
    const pageContexts = new Set<KustoRouterContext>();
    // URL patterns of those routes, sent to the browser so prefetch / anchor interception
    // only ever touch page URLs (never an arbitrary link such as /logout).
    const pageRoutes = (): string[] => [...new Set([...pageContexts].map((ctx) => ctx.basePath || '/'))];
    // Those with `prefetch: false`: their props() must only run for a real visit.
    const noPrefetchContexts = new Set<KustoRouterContext>();
    const noPrefetchRoutes = (): string[] => [...new Set([...noPrefetchContexts].map((ctx) => ctx.basePath || '/'))];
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
        version: '0.10.0',
        close,

        routerMethods: {
            GET_REACT(ctx: KustoRouterContext, component: string, routeOptions?: ReactRouteOptions): void {
                if (!component || typeof component !== 'string') {
                    throw new Error('[kusto-react] GET_REACT requires a page component name, e.g. GET_REACT("Home").');
                }
                const effectiveSsr = routeOptions?.ssr ?? globalSsr;
                checkPageName(component);
                pageContexts.add(ctx);
                if (routeOptions?.prefetch === false) noPrefetchContexts.add(ctx);
                const serveShell = async (req: Request, res: Response): Promise<void> => {
                    serving = true;
                    // The same URL answers with HTML (document load) or JSON (client-side navigation),
                    // so caches must key on the navigation header. Set before props(), so redirects and
                    // error answers carry it too.
                    res.vary?.(NAV_HEADER);
                    // A page can be personal, so by default only the browser may keep it, and must ask
                    // again. Set before props() too, so that redirects and errors inherit it and props()
                    // has the last word. A stricter value from the app's middleware stays; an app-wide
                    // `public, max-age` is meant for other responses.
                    const isNav = req.get?.(NAV_HEADER) === '1';
                    if (!/\b(no-store|private)\b/i.test(String(res.get?.('Cache-Control') ?? ''))) {
                        res.set?.('Cache-Control', isNav ? 'private, no-store' : 'private, no-cache');
                    }
                    const props = typeof routeOptions?.props === 'function'
                        ? await routeOptions.props(req)
                        : (routeOptions?.props ?? {});
                    // props() answered by itself, e.g. req.res.redirect('/login'): nothing left to send.
                    if (res.headersSent) return;
                    const title = routeOptions?.title ?? defaultTitle;
                    const m = getManifest();
                    res.set?.('X-Content-Type-Options', 'nosniff');
                    if (isNav) {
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
                    res.status(200).type('html').send(renderShell({
                        page: component,
                        props,
                        clientSrc: m ? assetUrl(m.entry) : undefined,
                        cssSrc: m ? m.css.map(assetUrl) : [],
                        pageCss: m ? pageCss(m, component) : [],
                        routes: pageRoutes(),
                        noPrefetch: noPrefetchRoutes(),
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
                requireServer: globalSsr,
                appDir: ctx.appDir,
                serverOnly: options.serverOnly,
            });
            if (result) ctx.log.Info(`React build ${result.build}: ${Object.keys(result.pages).length} page chunk(s), entry ${result.entry}`);
        },
    };
}
