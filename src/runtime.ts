/**
 * Browser runtime: mounts the page named in the boot data and runs client-side navigation.
 *
 * The generated client entry imports this module and calls {@link boot} with one lazy loader per
 * page (each page is its own code-split chunk). Navigation works like this:
 *
 * - `<Link>` / `useNavigate()` go through a react-router `<Router>` whose navigator loads the
 *   next page (JSON from its `GET_REACT` route + its code chunk) BEFORE committing the URL.
 * - Anything that is not a `GET_REACT` page gets a real browser navigation. The URL is only pushed
 *   on success, so a fallback never leaves a pushed entry behind. (Re-loading a pushed entry ties
 *   the document's other pushed entries to the new document, which then can't handle Back.)
 * - A 404 from a router navigation is a client-only route of the current page (its own
 *   `<Routes>`): the URL changes and the page stays. Each history entry records the page it
 *   showed, so Back onto such an entry restores it.
 * - Back/forward (`popstate`) loads the page for the new URL the same way.
 */
import * as React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Router, NavigationType, createPath } from 'react-router-dom';
import type { Location, To } from 'react-router-dom';
import { KustoNavigationContext, IDLE_NAVIGATION, __setPrefetch } from './client';
import type { KustoNavigation } from './client';
import { NAV_HEADER, DATA_ELEMENT_ID } from './constants';
import type { BootData, NavPayload } from './constants';

/* ------------------------------------------------------------------------------------------ */
/* Types                                                                                      */
/* ------------------------------------------------------------------------------------------ */

type PageComponent = React.ComponentType<any>;
type PageModule = { default?: unknown };

/** Page key -> dynamic import of that page's module. */
export type PageLoaders = Record<string, () => Promise<PageModule>>;

/** Document-level navigations, injectable for tests. */
export interface BrowserAdapter {
    assign(url: string): void;
    replace(url: string): void;
    reload(): void;
}

export interface BootOptions {
    loaders: PageLoaders;
    /** Defaults to `#root`. */
    root?: HTMLElement;
    /** Defaults to the JSON in `#__KUSTO_DATA__`. */
    data?: BootData;
    /** Defaults to `window.location`. */
    adapter?: Partial<BrowserAdapter>;
}

type LoadResult =
    | { kind: 'page'; payload: NavPayload; Component: PageComponent }
    | { kind: 'notFound' }
    | { kind: 'hard'; url: string };

/** What a history entry remembers about the page it showed. */
interface EntryMemo {
    page: string;
    props: Record<string, unknown>;
    title: string;
    /** Stylesheets the page imports (see applyPageStyles). */
    css?: string[];
}

type ScrollIntent =
    | { type: 'top' }
    | { type: 'hash'; hash: string; orTop: boolean }
    | { type: 'restore'; key: string };

interface ViewState {
    page: string;
    Component: PageComponent;
    props: Record<string, unknown>;
    css: string[];
    location: Location;
    action: NavigationType;
    scroll: ScrollIntent | null;
}

/** Where a navigation came from: a 404 means a client-only route only for router navigations. */
type NavSource = 'router' | 'anchor';

/* ------------------------------------------------------------------------------------------ */
/* Small helpers                                                                              */
/* ------------------------------------------------------------------------------------------ */

const hasOwn = (obj: object, key: string): boolean => Object.prototype.hasOwnProperty.call(obj, key);

function createKey(): string {
    return Math.random().toString(36).slice(2, 10);
}

function isAbortError(error: unknown): boolean {
    return !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError';
}

function windowLocation(): Location {
    const st = window.history.state as { usr?: unknown; key?: string } | null;
    return {
        pathname: window.location.pathname,
        search: window.location.search,
        hash: window.location.hash,
        state: st && st.usr !== undefined ? st.usr : null,
        key: (st && typeof st.key === 'string' && st.key) || 'default',
    };
}

function entryMemo(): EntryMemo | null {
    const st = window.history.state as { kusto?: EntryMemo } | null;
    const memo = st && st.kusto;
    return memo && typeof memo.page === 'string' ? memo : null;
}

function toHref(to: To): string {
    return typeof to === 'string' ? to : createPath(to);
}

/**
 * Absolute same-origin URL for a path. Requests and navigations always use this, never the bare
 * path: a same-origin URL can normalize to a pathname starting with `//` (`/.//evil.example`),
 * which as a bare path would be protocol-relative, i.e. another site.
 */
function absolute(path: string): string {
    return window.location.origin + path;
}

/**
 * Matchers for the URL patterns of the `GET_REACT` routes (Express-style `:param`, `:param?`,
 * `*`, `*name`, and file-route `[param]` / `[...rest]` segments). Prefetch and plain-anchor interception
 * only ever touch URLs that match: a hovered `<a href="/logout">` must never be requested.
 */
export function compileRoutes(patterns: unknown): RegExp[] {
    if (!Array.isArray(patterns)) return [];
    const out: RegExp[] = [];
    for (const raw of patterns) {
        if (typeof raw !== 'string') continue;
        const segments = raw.split('/').filter(Boolean);
        let src = '';
        for (const seg of segments) {
            if (seg === '*' || /^\[\.\.\.[^\]]+\]$/.test(seg)) src += '(?:/.*)?';
            else if (/^\*[^/]+$/.test(seg)) src += '/.+';
            else if (/^:[^/]+\?$/.test(seg)) src += '(?:/[^/]+)?';
            else if (/^:[^/]+$/.test(seg) || /^\[[^\]]+\]$/.test(seg)) src += '/[^/]+';
            else src += '/' + seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
        out.push(new RegExp(`^${src}/?$`, 'i'));
    }
    return out;
}

/** Resolve `href` against the current URL; `null` for other origins and non-http(s) schemes. */
function sameOriginUrl(href: string): URL | null {
    let url: URL;
    try {
        url = new URL(href, window.location.href);
    } catch {
        return null;
    }
    if (url.origin !== window.location.origin) return null;
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url;
}

function isPayload(value: unknown): value is NavPayload {
    if (!value || typeof value !== 'object') return false;
    const v = value as Record<string, unknown>;
    return v.__kusto === 1 && typeof v.page === 'string';
}

function saveDataMode(): boolean {
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    return !!conn && (conn.saveData === true || /(^|-)2g$/.test(conn.effectiveType ?? ''));
}

/** Anchor a click/hover is about, if it is a plain same-tab link the runtime may handle. */
function eligibleAnchor(target: EventTarget | null): { anchor: HTMLAnchorElement; url: URL } | null {
    const el = target instanceof Element ? target.closest('a[href]') : null;
    if (!el || !(el instanceof HTMLAnchorElement)) return null;
    if (el.hasAttribute('download')) return null;
    const tgt = el.getAttribute('target');
    if (tgt && tgt !== '_self') return null;
    if (/(^|\s)external(\s|$)/i.test(el.getAttribute('rel') ?? '')) return null;
    if (el.hasAttribute('data-kusto-reload')) return null;
    const url = sameOriginUrl(el.getAttribute('href') ?? '');
    return url ? { anchor: el, url } : null;
}

/* ------------------------------------------------------------------------------------------ */
/* Scroll restoration (per history entry, survives reloads)                                   */
/* ------------------------------------------------------------------------------------------ */

const SCROLL_STORE = 'kusto-react:scroll';
const SCROLL_LIMIT = 100;

function readScrollStore(): Record<string, [number, number]> {
    try {
        const raw = window.sessionStorage.getItem(SCROLL_STORE);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
        return {};
    }
}

function saveScroll(key: string): void {
    try {
        const store = readScrollStore();
        delete store[key]; // re-insert so the newest entries survive trimming
        store[key] = [window.scrollX, window.scrollY];
        const keys = Object.keys(store);
        for (let i = 0; i < keys.length - SCROLL_LIMIT; i++) delete store[keys[i]];
        window.sessionStorage.setItem(SCROLL_STORE, JSON.stringify(store));
    } catch {
        /* storage unavailable (privacy mode, quota): scroll restoration is best effort */
    }
}

function savedScroll(key: string): [number, number] | null {
    const pos = readScrollStore()[key];
    return Array.isArray(pos) && pos.length === 2 ? pos : null;
}

/* ------------------------------------------------------------------------------------------ */
/* Route announcer (screen readers hear the new page title)                                   */
/* ------------------------------------------------------------------------------------------ */

function createAnnouncer(): (text: string) => void {
    let node: HTMLElement | null = null;
    return (text: string) => {
        if (!node) {
            node = document.createElement('div');
            node.id = '__kusto_announcer';
            node.setAttribute('aria-live', 'assertive');
            node.setAttribute('aria-atomic', 'true');
            node.setAttribute('role', 'status');
            node.style.cssText =
                'position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0';
            document.body.appendChild(node);
        }
        node.textContent = text;
    };
}

/* ------------------------------------------------------------------------------------------ */
/* Page stylesheets (CSS a page imports)                                                      */
/* ------------------------------------------------------------------------------------------ */

const STYLE_TIMEOUT = 3000;
const styleLoads = new Map<string, Promise<void>>();

const PAGE_CSS_ATTR = 'data-kusto-page-css';
/** A media query that never matches: the sheet downloads and parses but applies to nothing. */
const DISABLED_MEDIA = 'not all';

function cssList(hrefs: unknown): string[] {
    if (!Array.isArray(hrefs)) return [];
    const out: string[] = [];
    for (const raw of hrefs) {
        const url = typeof raw === 'string' ? sameOriginUrl(raw) : null;
        if (url) out.push(url.href);
    }
    return out;
}

function pageStyleLinks(): HTMLLinkElement[] {
    return Array.from(document.querySelectorAll<HTMLLinkElement>(`link[rel="stylesheet"][${PAGE_CSS_ATTR}]`));
}

/**
 * Make sure each page stylesheet is in the document and loaded, WITHOUT applying it: it is added
 * with a never-matching media query, so prefetching page B (or leaving it) never restyles page A.
 * {@link applyPageStyles} switches the right ones on when a page is shown. Never rejects: a
 * failed or slow stylesheet must not block navigation.
 */
function ensureStyles(hrefs: unknown): Promise<void> {
    const list = cssList(hrefs);
    if (list.length === 0) return Promise.resolve();
    const waits: Promise<void>[] = [];
    for (const key of list) {
        let wait = styleLoads.get(key);
        if (!wait) {
            const existing = pageStyleLinks().some((l) => l.href === key);
            wait = existing
                ? Promise.resolve()
                : new Promise<void>((resolve) => {
                      const link = document.createElement('link');
                      link.rel = 'stylesheet';
                      link.href = key;
                      link.media = DISABLED_MEDIA;
                      link.setAttribute(PAGE_CSS_ATTR, '');
                      const done = (): void => {
                          clearTimeout(timer);
                          resolve();
                      };
                      const timer = setTimeout(done, STYLE_TIMEOUT);
                      link.addEventListener('load', done);
                      link.addEventListener('error', done);
                      document.head.appendChild(link);
                  });
            styleLoads.set(key, wait);
        }
        waits.push(wait);
    }
    return Promise.all(waits).then(() => undefined);
}

/** Apply exactly the given page's stylesheets; every other page's sheets are switched off. */
function applyPageStyles(hrefs: string[]): void {
    const on = new Set(cssList(hrefs));
    for (const link of pageStyleLinks()) {
        if (on.has(link.href)) link.removeAttribute('media');
        else link.media = DISABLED_MEDIA;
    }
}

/* ------------------------------------------------------------------------------------------ */
/* Runtime (page loading, fetching, prefetch cache)                                           */
/* ------------------------------------------------------------------------------------------ */

const PREFETCH_LIMIT = 30;

interface Runtime {
    data: BootData;
    adapter: BrowserAdapter;
    loadComponent(page: string): Promise<PageComponent>;
    /** `pathAndSearch` is a path on this origin. A `hard` result carries an absolute URL. */
    load(pathAndSearch: string, signal?: AbortSignal): Promise<LoadResult>;
    prefetch(href: string): void;
    /** The path belongs to a `GET_REACT` route (see {@link compileRoutes}). */
    isPage(pathname: string): boolean;
    /** A fresh prefetched result for `pathAndSearch`, consumed (one navigation per prefetch). */
    takePrefetched(pathAndSearch: string): Promise<LoadResult> | null;
    /** Path + search of the page on screen (prefetching it is pointless). */
    shown: { current: string };
    announce(text: string): void;
}

function createRuntime(loaders: PageLoaders, data: BootData, adapter: BrowserAdapter): Runtime {
    const components = new Map<string, Promise<PageComponent>>();
    const prefetched = new Map<string, { at: number; result: Promise<LoadResult> }>();
    const shown = { current: window.location.pathname + window.location.search };

    const loadComponent = (page: string): Promise<PageComponent> => {
        let pending = components.get(page);
        if (!pending) {
            if (!hasOwn(loaders, page)) return Promise.reject(new Error(`page "${page}" is not in the client bundle`));
            pending = loaders[page]().then((mod) => {
                const Component = mod && mod.default;
                if (Component == null || (typeof Component !== 'function' && typeof Component !== 'object')) {
                    throw new Error(`module "${page}" has no default-exported component`);
                }
                return Component as PageComponent;
            });
            // A failed chunk load (e.g. a deploy removed it) must be retryable, not cached forever.
            pending.catch(() => components.delete(page));
            components.set(page, pending);
        }
        return pending;
    };

    const load = async (pathAndSearch: string, signal?: AbortSignal): Promise<LoadResult> => {
        const hard: LoadResult = { kind: 'hard', url: absolute(pathAndSearch) };
        let res: Response;
        try {
            res = await fetch(absolute(pathAndSearch), {
                headers: { Accept: 'application/json', [NAV_HEADER]: '1' },
                credentials: 'same-origin',
                signal,
            });
        } catch (error) {
            if (isAbortError(error)) throw error;
            return hard;
        }
        // A redirect (auth -> /login, trailing slash, ...): let the browser request the original URL
        // and follow it itself, rather than trusting and jumping to res.url.
        if (res.redirected) return hard;
        if (res.status === 404) return { kind: 'notFound' };
        const type = res.headers.get('content-type') ?? '';
        if (!res.ok || !/\bapplication\/json\b/i.test(type)) return hard;
        let payload: unknown;
        try {
            payload = await res.json();
        } catch (error) {
            if (isAbortError(error)) throw error;
            return hard;
        }
        if (!isPayload(payload)) return hard;
        // Another deploy answered: this document's code is stale, so load the page for real.
        if (payload.build && data.build && payload.build !== data.build) return hard;
        try {
            // Code and styles in parallel; the page is shown only once both are ready (no flash
            // of unstyled content).
            const [Component] = await Promise.all([loadComponent(payload.page), ensureStyles(payload.css)]);
            return { kind: 'page', payload, Component };
        } catch {
            return hard;
        }
    };

    const prefetch = (href: string): void => {
        if (saveDataMode()) return;
        const url = sameOriginUrl(href);
        if (!url) return;
        const key = url.pathname + url.search;
        if (key === shown.current) return;
        const hit = prefetched.get(key);
        if (hit && Date.now() - hit.at <= data.navigation.prefetchTtl) return;
        const result = load(key).catch((): LoadResult => ({ kind: 'hard', url: absolute(key) }));
        prefetched.set(key, { at: Date.now(), result });
        if (prefetched.size > PREFETCH_LIMIT) {
            const oldest = prefetched.keys().next().value;
            if (oldest !== undefined) prefetched.delete(oldest);
        }
    };

    const takePrefetched = (pathAndSearch: string): Promise<LoadResult> | null => {
        const hit = prefetched.get(pathAndSearch);
        if (!hit) return null;
        prefetched.delete(pathAndSearch);
        return Date.now() - hit.at <= data.navigation.prefetchTtl ? hit.result : null;
    };

    const routes = compileRoutes(data.routes);
    const isPage = (pathname: string): boolean => routes.some((re) => re.test(pathname));

    return { data, adapter, loadComponent, load, prefetch, takePrefetched, isPage, shown, announce: createAnnouncer() };
}

/* ------------------------------------------------------------------------------------------ */
/* <KustoApp>: the router around the current page                                             */
/* ------------------------------------------------------------------------------------------ */

/** Imperative handle the document-level listeners (anchor clicks) use. */
interface AppHandle {
    navigate(to: To, usr: unknown, replace: boolean, source: NavSource, preventScrollReset?: boolean): void;
}

interface KustoAppProps {
    rt: Runtime;
    page: string;
    Component: PageComponent;
    props: Record<string, unknown>;
    css: string[];
    handle: { current: AppHandle | null };
}

function KustoApp({ rt, page, Component, props, css, handle }: KustoAppProps): React.ReactElement {
    const [view, setView] = React.useState<ViewState>(() => ({
        page,
        Component,
        props,
        css,
        location: windowLocation(),
        action: NavigationType.Pop,
        scroll: null,
    }));
    const [pending, setPending] = React.useState<KustoNavigation>(IDLE_NAVIGATION);
    const current = React.useRef(view);
    current.current = view;
    // Only the latest navigation may commit; superseded loads are aborted or ignored.
    const seq = React.useRef(0);
    const inflight = React.useRef<AbortController | null>(null);

    const startLoad = (): number => {
        inflight.current?.abort();
        inflight.current = null;
        return ++seq.current;
    };

    const navigate = React.useCallback(
        (to: To, usr: unknown, replaceEntry: boolean, source: NavSource, preventScrollReset?: boolean): void => {
            const url = sameOriginUrl(toHref(to));
            if (!url) {
                // Never leave the site from the router: navigate('//evil.example') built from user
                // input (e.g. ?next=) must not become an open redirect. External links belong in a
                // plain <a href> (a <Link> to an absolute URL already renders one).
                console.error(`[kusto-react] Refused client-side navigation to "${toHref(to)}" (another origin or scheme). Use <a href> for external links.`);
                return;
            }
            const id = startLoad();
            const loc: Location = {
                pathname: url.pathname,
                search: url.search,
                hash: url.hash,
                state: usr === undefined ? null : usr,
                key: createKey(),
            };
            const target = loc.pathname + loc.search;
            const shownLoc = current.current.location;
            // Navigating to the URL already on screen replaces its entry (no duplicate history).
            const replace = replaceEntry || (target === rt.shown.current && loc.hash === shownLoc.hash);
            const action = replace ? NavigationType.Replace : NavigationType.Push;

            const commit = (next: NavPayload | null, NextComponent: PageComponent | null): void => {
                const prev = current.current;
                saveScroll(prev.location.key);
                const memo: EntryMemo = next
                    ? { page: next.page, props: next.props ?? {}, title: next.title, css: cssList(next.css) }
                    : { page: prev.page, props: prev.props, title: document.title, css: prev.css };
                if (next && typeof next.title === 'string') document.title = next.title;
                if (next) applyPageStyles(memo.css ?? []);
                const entry = { usr: loc.state, key: loc.key, kusto: memo };
                if (replace) window.history.replaceState(entry, '', absolute(fullPath(loc)));
                else window.history.pushState(entry, '', absolute(fullPath(loc)));
                rt.shown.current = target;
                let scroll: ScrollIntent | null;
                if (preventScrollReset) scroll = loc.hash ? { type: 'hash', hash: loc.hash, orTop: false } : null;
                else if (next) scroll = loc.hash ? { type: 'hash', hash: loc.hash, orTop: true } : { type: 'top' };
                else scroll = loc.hash ? { type: 'hash', hash: loc.hash, orTop: false } : null;
                setView({
                    page: memo.page,
                    Component: NextComponent ?? prev.Component,
                    props: memo.props,
                    css: memo.css ?? [],
                    location: loc,
                    action,
                    scroll,
                });
                setPending(IDLE_NAVIGATION);
                if (next) rt.announce(document.title || loc.pathname);
            };

            const leave = (href: string): void => {
                if (replace) rt.adapter.replace(href);
                else rt.adapter.assign(href);
            };

            // Same document URL (hash-only change): nothing to load.
            if (target === rt.shown.current) {
                commit(null, null);
                return;
            }

            setPending({ state: 'loading', location: { pathname: loc.pathname, search: loc.search, hash: loc.hash } });
            let result = rt.takePrefetched(target);
            if (!result) {
                const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                inflight.current = ctrl;
                result = rt.load(target, ctrl?.signal);
            }
            result.then(
                (r) => {
                    if (id !== seq.current) return;
                    inflight.current = null;
                    if (r.kind === 'page') commit(r.payload, r.Component);
                    else if (r.kind === 'notFound' && source === 'router') commit(null, null);
                    else leave(r.kind === 'hard' ? r.url + loc.hash : absolute(fullPath(loc)));
                },
                (error) => {
                    if (id !== seq.current || isAbortError(error)) return;
                    leave(absolute(fullPath(loc)));
                },
            );
        },
        // rt and the state setters are stable for the app's lifetime.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );

    // react-router's navigator: <Link>, useNavigate(), <Navigate>, useHref().
    const navigator = React.useMemo(
        () => ({
            createHref: (to: To) => toHref(to),
            encodeLocation: (to: To) => {
                const u = new URL(toHref(to), window.location.href);
                return { pathname: u.pathname, search: u.search, hash: u.hash };
            },
            go: (delta: number) => window.history.go(delta),
            push: (to: To, state?: unknown, opts?: { preventScrollReset?: boolean }) =>
                navigate(to, state, false, 'router', opts?.preventScrollReset),
            replace: (to: To, state?: unknown, opts?: { preventScrollReset?: boolean }) =>
                navigate(to, state, true, 'router', opts?.preventScrollReset),
        }),
        [navigate],
    );

    React.useEffect(() => {
        handle.current = { navigate };
        return () => {
            handle.current = null;
        };
    }, [handle, navigate]);

    // Restore the scroll position on a reload / back-forward into this document.
    React.useLayoutEffect(() => {
        const key = current.current.location.key;
        const navType = (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type;
        if (navType === 'reload' || navType === 'back_forward') {
            const pos = savedScroll(key);
            if (pos) window.scrollTo(pos[0], pos[1]);
        }
    }, []);

    // Back/forward: the URL has already changed, so load what lives there and swap it in.
    React.useEffect(() => {
        const onPop = (): void => {
            const id = startLoad();
            const prev = current.current;
            saveScroll(prev.location.key);
            const loc = windowLocation();
            const target = loc.pathname + loc.search;
            // An entry this runtime created has a key; a plain #fragment link's entry has none, and
            // the browser has already scrolled to its target, so leave scrolling alone then.
            const st = window.history.state as { key?: unknown } | null;
            const ours = !!st && typeof st.key === 'string';
            const scroll: ScrollIntent | null = ours ? { type: 'restore', key: loc.key } : null;
            const show = (memo: EntryMemo | null, Next: PageComponent | null): void => {
                const swap = !!(memo && Next);
                if (memo && typeof memo.title === 'string') document.title = memo.title;
                if (swap) applyPageStyles(memo!.css ?? []);
                rt.shown.current = target;
                setView({
                    page: swap ? memo!.page : prev.page,
                    Component: Next ?? prev.Component,
                    props: swap ? memo!.props : prev.props,
                    css: swap ? memo!.css ?? [] : prev.css,
                    location: loc,
                    action: NavigationType.Pop,
                    scroll,
                });
                setPending(IDLE_NAVIGATION);
                if (Next && memo && memo.page !== prev.page) rt.announce(document.title || loc.pathname);
            };
            // Not a server page (client-only route): show the page this entry was showing.
            const restoreEntry = (): void => {
                const memo = entryMemo();
                if (!memo) {
                    show(null, null);
                    return;
                }
                Promise.all([rt.loadComponent(memo.page), ensureStyles(memo.css)]).then(
                    ([Next]) => id === seq.current && show(memo, Next),
                    () => id === seq.current && rt.adapter.reload(),
                );
            };
            if (target === rt.shown.current) {
                show(null, null);
                return;
            }
            setPending({ state: 'loading', location: { pathname: loc.pathname, search: loc.search, hash: loc.hash } });
            const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            inflight.current = ctrl;
            rt.load(target, ctrl?.signal).then(
                (r) => {
                    if (id !== seq.current) return;
                    inflight.current = null;
                    if (r.kind === 'page') {
                        show({ page: r.payload.page, props: r.payload.props ?? {}, title: r.payload.title, css: cssList(r.payload.css) }, r.Component);
                    } else if (r.kind === 'notFound') {
                        restoreEntry();
                    } else {
                        rt.adapter.reload();
                    }
                },
                (error) => {
                    if (id !== seq.current || isAbortError(error)) return;
                    rt.adapter.reload();
                },
            );
        };
        const onPageHide = (): void => saveScroll(current.current.location.key);
        window.addEventListener('popstate', onPop);
        window.addEventListener('pagehide', onPageHide);
        return () => {
            window.removeEventListener('popstate', onPop);
            window.removeEventListener('pagehide', onPageHide);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // After a navigation commits: honour the scroll intent.
    React.useLayoutEffect(() => {
        const s = view.scroll;
        if (!s) return;
        if (s.type === 'top') {
            window.scrollTo(0, 0);
        } else if (s.type === 'restore') {
            const pos = savedScroll(s.key);
            window.scrollTo(pos ? pos[0] : 0, pos ? pos[1] : 0);
        } else {
            let id = s.hash.slice(1);
            try {
                id = decodeURIComponent(id);
            } catch {
                /* keep the raw fragment */
            }
            const el = id ? document.getElementById(id) : null;
            if (el) el.scrollIntoView();
            else if (s.orTop) window.scrollTo(0, 0);
        }
    }, [view]);

    const Page = view.Component;
    return React.createElement(
        Router,
        { location: view.location, navigationType: view.action, navigator },
        React.createElement(
            KustoNavigationContext.Provider,
            { value: pending },
            // key: a different page remounts; the same page under a new URL just gets new props.
            React.createElement(Page, { ...view.props, key: view.page }),
        ),
    );
}

function fullPath(loc: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
    return loc.pathname + loc.search + loc.hash;
}

/* ------------------------------------------------------------------------------------------ */
/* Document-level listeners: prefetch on intent, optional plain-anchor interception           */
/* ------------------------------------------------------------------------------------------ */

const HOVER_DELAY = 65;

type Cleanup = () => void;

/** addEventListener that returns its own remover. */
function listen<K extends keyof DocumentEventMap>(
    target: Document,
    type: K,
    fn: (e: DocumentEventMap[K]) => void,
    options?: AddEventListenerOptions,
): Cleanup {
    target.addEventListener(type, fn, options);
    return () => target.removeEventListener(type, fn, options);
}

function installPrefetch(rt: Runtime): Cleanup {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cancel = (): void => {
        if (timer) clearTimeout(timer);
        timer = null;
    };
    const candidate = (target: EventTarget | null): string | null => {
        const hit = eligibleAnchor(target);
        if (!hit || hit.anchor.getAttribute('data-kusto-prefetch') === 'false') return null;
        if (!rt.isPage(hit.url.pathname)) return null; // never request arbitrary links (/logout, files)
        return hit.url.pathname + hit.url.search;
    };
    const now = (e: Event): void => {
        const url = candidate(e.target);
        if (url) rt.prefetch(url);
    };
    const removers = [
        listen(document, 'mouseover', (e) => {
            const url = candidate(e.target);
            if (!url) return;
            cancel();
            timer = setTimeout(() => rt.prefetch(url), HOVER_DELAY);
        }),
        listen(document, 'mouseout', cancel),
        listen(document, 'focusin', now),
        listen(document, 'touchstart', now, { passive: true }),
    ];
    return () => {
        cancel();
        removers.forEach((r) => r());
    };
}

function installAnchorInterception(rt: Runtime, handle: { current: AppHandle | null }): Cleanup {
    // Bubble phase on document: React's own handlers (a <Link> calls preventDefault) run first.
    return listen(document, 'click', (e) => {
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        const hit = eligibleAnchor(e.target);
        // Only links to GET_REACT routes: anything else is left to the browser (no double request).
        if (!hit || !handle.current || !rt.isPage(hit.url.pathname)) return;
        e.preventDefault();
        handle.current.navigate(hit.url.pathname + hit.url.search + hit.url.hash, undefined, false, 'anchor');
    });
}

/* ------------------------------------------------------------------------------------------ */
/* Dev: live reload + build error overlay                                                     */
/* ------------------------------------------------------------------------------------------ */

function installDevClient(eventsUrl: string, adapter: BrowserAdapter): Cleanup {
    if (typeof EventSource === 'undefined') return () => undefined;
    let overlay: HTMLElement | null = null;
    const hide = (): void => {
        overlay?.remove();
        overlay = null;
    };
    const show = (message: string): void => {
        hide();
        overlay = document.createElement('div');
        overlay.id = '__kusto_dev_overlay';
        overlay.setAttribute('role', 'alert');
        overlay.style.cssText =
            'position:fixed;inset:0;z-index:2147483647;background:rgba(15,17,21,.94);color:#f3f4f6;' +
            'font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;padding:32px;overflow:auto';
        const title = document.createElement('div');
        title.textContent = 'Kusto React — build failed';
        title.style.cssText = 'color:#f87171;font-weight:600;font-size:15px;margin-bottom:16px';
        const pre = document.createElement('pre');
        pre.textContent = message; // textContent: compiler output is never parsed as HTML
        pre.style.cssText = 'white-space:pre-wrap;margin:0';
        const hint = document.createElement('div');
        hint.textContent = 'Fix the error and save — the page reloads on the next successful build.';
        hint.style.cssText = 'color:#9ca3af;margin-top:16px';
        overlay.append(title, pre, hint);
        document.body.appendChild(overlay);
    };
    const es = new EventSource(eventsUrl);
    let lost = false;
    es.addEventListener('reload', () => adapter.reload());
    es.addEventListener('build-error', (e) => show(String((e as MessageEvent).data ?? '')));
    es.addEventListener('build-ok', hide);
    es.addEventListener('error', () => {
        lost = true;
    });
    // The dev server restarted (new code): reload once it is reachable again.
    es.addEventListener('open', () => {
        if (lost) adapter.reload();
    });
    return () => {
        es.close();
        hide();
    };
}

/* ------------------------------------------------------------------------------------------ */
/* boot                                                                                       */
/* ------------------------------------------------------------------------------------------ */

function readBootData(): BootData | null {
    const el = document.getElementById(DATA_ELEMENT_ID);
    if (!el) return null;
    try {
        return JSON.parse(el.textContent ?? '') as BootData;
    } catch {
        return null;
    }
}

/**
 * Mount the page named in the boot data and start client-side navigation. Resolves to a function
 * that unmounts the app and removes every listener it installed.
 */
export async function boot(opts: BootOptions): Promise<Cleanup> {
    const noop: Cleanup = () => undefined;
    const root = opts.root ?? document.getElementById('root');
    const data = opts.data ?? readBootData();
    if (!root) return noop;
    if (!data) {
        root.textContent = 'Kusto React: boot data is missing or invalid.';
        return noop;
    }
    const adapter: BrowserAdapter = {
        assign: (url) => window.location.assign(url),
        replace: (url) => window.location.replace(url),
        reload: () => window.location.reload(),
        ...opts.adapter,
    };
    // Kept for pages/tools that read them (pre-0.9 globals).
    const w = window as unknown as Record<string, unknown>;
    w.__KUSTO_PAGE__ = data.page;
    w.__KUSTO_PROPS__ = data.props;
    w.__KUSTO_SSR__ = data.ssr;

    if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
    // Give the document's own entry a key (scroll restoration) and record the page it shows, so
    // Back onto it from a client-only route can restore it (see commit in KustoApp).
    const st = window.history.state as Record<string, unknown> | null;
    const base = st && typeof st === 'object' ? st : {};
    window.history.replaceState(
        {
            ...base,
            key: typeof base.key === 'string' && base.key ? base.key : createKey(),
            kusto: { page: data.page, props: data.props ?? {}, title: document.title, css: cssList(data.css) },
        },
        '',
    );
    const cleanups: Cleanup[] = [];
    if (data.dev) cleanups.push(installDevClient(data.dev.events, adapter));
    const dispose: Cleanup = () => {
        while (cleanups.length) cleanups.pop()!();
    };

    const rt = createRuntime(opts.loaders, data, adapter);
    let Component: PageComponent;
    try {
        Component = await rt.loadComponent(data.page);
    } catch (error) {
        console.error(`[kusto-react] Could not load page "${data.page}".`, error);
        // Server-rendered markup is still useful without JS; only replace an empty root.
        if (!data.ssr) root.textContent = `Kusto React: page "${data.page}" was not found in the client bundle.`;
        return dispose;
    }

    const handle: { current: AppHandle | null } = { current: null };
    __setPrefetch((h) => rt.prefetch(h));
    cleanups.push(() => __setPrefetch(null));
    if (data.navigation.prefetch) cleanups.push(installPrefetch(rt));
    if (data.navigation.anchors) cleanups.push(installAnchorInterception(rt, handle));

    // KustoApp renders no DOM of its own, so SSR markup (StaticRouter > Page) hydrates cleanly.
    const element = React.createElement(KustoApp, {
        rt,
        page: data.page,
        Component,
        props: data.props ?? {},
        css: cssList(data.css),
        handle,
    });
    const reactRoot = data.ssr ? hydrateRoot(root, element) : createRoot(root);
    if (!data.ssr) reactRoot.render(element);
    cleanups.push(() => reactRoot.unmount());
    return dispose;
}
