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
 * - A 404 from a router navigation to a URL no `GET_REACT` route owns is a client-only route of the
 *   current page (its own `<Routes>`): the URL changes and the page stays. Each history entry records the page it
 *   showed, so Back onto such an entry restores it.
 * - Back/forward (`popstate`) loads the page for the new URL the same way.
 */
import * as React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Router, NavigationType, createPath } from 'react-router-dom';
import type { Location, To } from 'react-router-dom';
import {
    KustoNavigationContext,
    IDLE_NAVIGATION,
    __allowUnload,
    __askToLeave,
    __isGuarded,
    __setPublicEnv,
    __setRuntime,
} from './client';
import type { KustoNavigation, SetUrlOptions } from './client';
import { NAV_HEADER, FROM_HEADER, RELOAD_HEADER, DATA_ELEMENT_ID, INLINE_FLAG } from './constants';
import type { BootData, NavPayload } from './constants';
import { receiveLate, scrollWhileArriving } from './late';
import type { LateValues } from './late';
import { settledPromise } from './settled';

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
    /** The `app` component, rendered around every page. */
    app?: () => Promise<PageModule>;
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
    /** Load the document. `failed`: only because the server was unreachable or broken. */
    | { kind: 'hard'; url: string; failed?: boolean };

/** What a history entry remembers about the page it showed. */
interface EntryMemo {
    page: string;
    props: Record<string, unknown>;
    title: string;
    /** Stylesheets the page imports (see applyPageStyles). */
    css?: string[];
    /** Some of the props are promises (see `NavPayload.deferred`), which `history.state` cannot hold. */
    live?: boolean;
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
    /** Changes when the same page must start over (see `remount` in KustoApp). */
    mount: number;
    /** Its props came from a client-side navigation, not from the document. */
    fetched: boolean;
    /** The page instance this history entry belongs to; `''` on a client-only route. */
    visit: string;
    /** The page chose this URL itself (setUrl). */
    owned: boolean;
    /** Props must not be copied into `history.state` (see `BootData.ephemeral`). */
    ephemeral: boolean;
    /** See {@link EntryMemo}. */
    live: boolean;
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

/** The part of the Navigation API used here. */
interface NavigationApi extends EventTarget {
    currentEntry?: { index: number } | null;
}

/** Position of the current entry in the session history, where the browser tells. */
function navigationIndex(): number | null {
    const at = (window as unknown as { navigation?: NavigationApi }).navigation?.currentEntry?.index;
    return typeof at === 'number' && at >= 0 ? at : null;
}

function entryIndex(): number {
    const st = window.history.state as { idx?: unknown } | null;
    return typeof st?.idx === 'number' ? st.idx : 0;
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

/** A character of a pattern as it appears in `location.pathname` (percent-encoded), made literal. */
function literal(char: string): string {
    const encoded = /[^\x21-\x7e]/.test(char) ? encodeURIComponent(char) : char;
    return encoded.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** End of the `(...)` group that starts at `start` (escapes and character classes respected), or -1. */
function groupEnd(text: string, start: number): number {
    let depth = 0;
    let inClass = false;
    for (let i = start; i < text.length; i++) {
        const c = text[i];
        if (c === '\\') i++;
        else if (inClass) inClass = c !== ']';
        else if (c === '[') inClass = true;
        else if (c === '(') depth++;
        else if (c === ')' && --depth === 0) return i;
    }
    return -1;
}

/** Regular expression source for one route pattern (see {@link compileRoutes}). */
function routeSource(raw: string): string {
    const p = raw.replace(/\/{2,}/g, '/').replace(/\/$/, '').replace(/^(?=[^/{])/, '/');
    let out = '';
    let i = 0;
    const take = (re: RegExp): string | null => {
        re.lastIndex = i;
        const m = re.exec(p);
        if (m) i += m[0].length;
        return m && m[0];
    };
    const takeName = (): string | null => take(/[\p{L}\p{N}_$]+|"[^"]+"/uy);
    const takeGroup = (): string => {
        const end = groupEnd(p, i);
        if (end < 0) throw new Error('unbalanced group');
        const inner = p.slice(i + 1, end);
        i = end + 1;
        return `(?:${inner.startsWith('?') ? `(${inner})` : inner})`;
    };
    /** Append something that may be missing together with the slash before it. */
    const optional = (source: string): void => {
        const slash = out.endsWith('/');
        if (slash) out = out.slice(0, -1);
        out += `(?:${slash ? '/' : ''}${source})?`;
    };
    while (i < p.length) {
        const c = p[i];
        if (take(/\[\.\.\.[^\]]+\]/y)) {
            optional('.*');
        } else if (take(/\[[^\]]+\]/y)) {
            out += '[^/]+?';
        } else if (c === '(') {
            out += takeGroup() + (take(/[?+*]/y) ?? '');
        } else if (c === '\\') {
            i++;
            out += literal(take(/[^]/uy) ?? '');
        } else if (c === '{') {
            i++;
            out += '(?:';
        } else if (c === '}') {
            i++;
            out += ')?';
        } else if (c === '*') {
            i++;
            if (takeName()) out += '.+';
            else if (out.endsWith('/') && (i === p.length || p[i] === '/')) optional('.*');
            else out += '.*';
        } else if (c === ':' && /[\p{L}\p{N}_$"]/u.test(p[i + 1] ?? '')) {
            i++;
            takeName();
            const own = p[i] === '(' ? takeGroup() : null;
            const param = own ?? '[^/]+?';
            if (take(/\?/y)) optional(param);
            else if (take(/\+/y)) out += own ? `${own}+` : param;
            else out += param;
        } else if (c === '?') {
            i++;
            out += '?'; // Express 4: the character before it is optional
        } else {
            out += literal(take(/[^]/uy)!);
        }
    }
    return out;
}

/**
 * Matchers for the URL patterns of the `GET_REACT` routes, in the syntax of Express 4 and 5 (`:param`,
 * `:param(\\d+)`, `:param?`, `{/:param}`, `*`, `*name`) and of file routes (`[param]`, `[...rest]`).
 * Prefetch and plain-anchor interception only ever touch URLs that match: a hovered
 * `<a href="/logout">` must never be requested.
 */
export function compileRoutes(patterns: unknown): RegExp[] {
    if (!Array.isArray(patterns)) return [];
    const out: RegExp[] = [];
    for (const raw of patterns) {
        if (typeof raw !== 'string') continue;
        try {
            out.push(new RegExp(`^${routeSource(raw)}/?$`, 'i'));
        } catch {
            /* a pattern this matcher cannot express: links to it load the document */
        }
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

/** Put the deferred values among the props, as promises the page can read without showing a fallback. */
function revive(payload: NavPayload): NavPayload {
    const { deferred } = payload;
    if (!deferred) return payload;
    const promises = Object.entries(deferred).map(([name, result]) => [name, settledPromise(result)]);
    return { ...payload, props: { ...payload.props, ...Object.fromEntries(promises) } };
}

/** What a history entry remembers about a page that was just loaded. */
function memoOf(payload: NavPayload): EntryMemo {
    const { page, props, title, css, deferred } = payload;
    return { page, props: props ?? {}, title, css: cssList(css), live: !!deferred };
}

/** The same for the page on screen. */
function memoOfView({ page, props, css, live }: ViewState): EntryMemo {
    return { page, props, title: document.title, css, live };
}

function saveDataMode(): boolean {
    const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    return !!conn && (conn.saveData === true || /(^|-)2g$/.test(conn.effectiveType ?? ''));
}

/** Anchor a click/hover is about, if it is a plain same-tab link the runtime may handle. */
function eligibleAnchor(target: EventTarget | null): { anchor: HTMLAnchorElement; url: URL } | null {
    const el = target instanceof Element ? target.closest('a[href]') : null;
    if (!el || !(el instanceof HTMLAnchorElement)) return null;
    if (el.isContentEditable) return null; // a link inside a rich-text editor is being edited, not followed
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

function saveScroll(key: string, position: [number, number] = [window.scrollX, window.scrollY]): void {
    try {
        const store = readScrollStore();
        delete store[key]; // re-insert so the newest entries survive trimming
        store[key] = position;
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
                      const failed = (): void => {
                          // Try again on the next visit instead of leaving the page unstyled for good.
                          styleLoads.delete(key);
                          link.remove();
                          done();
                      };
                      const timer = setTimeout(done, STYLE_TIMEOUT);
                      link.addEventListener('load', done);
                      link.addEventListener('error', failed);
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
/** As many entries as browsers keep themselves. */
const ADOPT_LIMIT = 50;

interface Runtime {
    data: BootData;
    adapter: BrowserAdapter;
    loadComponent(page: string): Promise<PageComponent>;
    /** `pathAndSearch` is a path on this origin. A `hard` result carries an absolute URL. */
    load(pathAndSearch: string, signal?: AbortSignal, refresh?: boolean): Promise<LoadResult>;
    prefetch(href: string): void;
    /** Forget prefetched results: all, or the one for `href`. */
    clearPrefetch(href?: string): void;
    /** The path belongs to a `GET_REACT` route (see {@link compileRoutes}). */
    isPage(pathname: string): boolean;
    /** A fresh prefetched result for `pathAndSearch`, consumed (one navigation per prefetch). */
    takePrefetched(pathAndSearch: string): Promise<LoadResult> | null;
    /** Path + search of the page on screen (prefetching it is pointless). */
    shown: { current: string };
    /** Path + search the page's props were loaded for (setUrl changes `shown`, not this). */
    loadedFrom: { current: string };
    /** Name of the page on screen. */
    page: { current: string };
    /** Path + search a navigation is loading right now, or `null`. */
    loading: { current: string | null };
    announce(text: string): void;
}

/** The component a module exports by default. */
function defaultExport(mod: PageModule | undefined): PageComponent | null {
    let value: any = mod?.default;
    // A compiled CommonJS module (`exports.default = ...`): the bundler's default is its `exports` object.
    if (value && typeof value === 'object' && value.__esModule) value = value.default;
    return typeof value === 'function' || (value && typeof value === 'object') ? (value as PageComponent) : null;
}

function createRuntime(loaders: PageLoaders, data: BootData, adapter: BrowserAdapter): Runtime {
    const components = new Map<string, Promise<PageComponent>>();
    const prefetched = new Map<string, { at: number; from: string; result: Promise<LoadResult> }>();
    const shown = { current: window.location.pathname + window.location.search };
    const loadedFrom = { current: shown.current };
    const page = { current: data.page };
    /** Value of the `FROM_HEADER`. Without the query: it may hold a token the page has since removed from its URL. */
    const from = (): string => `${encodeURIComponent(page.current)} ${encodeURIComponent(shown.current.split('?')[0])}`;
    const loading: { current: string | null } = { current: null };
    const never = compileRoutes(data.noPrefetch);

    const loadComponent = (page: string): Promise<PageComponent> => {
        let pending = components.get(page);
        if (!pending) {
            if (!hasOwn(loaders, page)) return Promise.reject(new Error(`page "${page}" is not in the client bundle`));
            pending = loaders[page]().then((mod) => {
                const Component = defaultExport(mod);
                if (!Component) {
                    throw new Error(`module "${page}" has no default-exported component`);
                }
                return Component;
            });
            // A failed chunk load (e.g. a deploy removed it) must be retryable, not cached forever.
            pending.catch(() => components.delete(page));
            components.set(page, pending);
        }
        return pending;
    };

    const load = async (pathAndSearch: string, signal?: AbortSignal, refresh = false): Promise<LoadResult> => {
        const hard: LoadResult = { kind: 'hard', url: absolute(pathAndSearch) };
        let res: Response;
        try {
            res = await fetch(absolute(pathAndSearch), {
                headers: { Accept: 'application/json', [NAV_HEADER]: '1', [FROM_HEADER]: from(), ...(refresh ? { [RELOAD_HEADER]: '1' } : {}) },
                credentials: 'same-origin',
                // Never followed here (see below): these headers and this page's path are for our server only.
                redirect: 'manual',
                signal,
            });
        } catch (error) {
            if (isAbortError(error)) throw error;
            return { ...hard, failed: true };
        }
        // A redirect (auth -> /login, trailing slash, ...): let the browser request the original URL
        // and follow it itself, rather than trusting and jumping to res.url.
        if (res.type === 'opaqueredirect' || res.redirected) return hard;
        // Any status: a page may answer 404 or 403 with its own page.
        let payload: unknown = null;
        if (/\bapplication\/json\b/i.test(res.headers.get('content-type') ?? '')) {
            try {
                payload = await res.json();
            } catch (error) {
                if (isAbortError(error)) throw error;
            }
        }
        if (!isPayload(payload)) return res.status === 404 ? { kind: 'notFound' } : { ...hard, failed: res.status >= 500 };
        // Another deploy answered: this document's code is stale, so load the page for real.
        if (payload.build && data.build && payload.build !== data.build) return hard;
        try {
            // Code and styles in parallel; the page is shown only once both are ready (no flash
            // of unstyled content).
            const [Component] = await Promise.all([loadComponent(payload.page), ensureStyles(payload.css)]);
            return { kind: 'page', payload: revive(payload), Component };
        } catch {
            return hard;
        }
    };

    const prefetch = (href: string): void => {
        if (saveDataMode()) return;
        const url = sameOriginUrl(href);
        if (!url) return;
        const key = url.pathname + url.search;
        if (key === shown.current || key === loading.current) return;
        if (never.some((re) => re.test(url.pathname))) return;
        const hit = prefetched.get(key);
        if (hit && hit.from === from() && Date.now() - hit.at <= data.navigation.prefetchTtl) return;
        const result = load(key).catch((): LoadResult => ({ kind: 'hard', url: absolute(key) }));
        prefetched.set(key, { at: Date.now(), from: from(), result });
        if (prefetched.size > PREFETCH_LIMIT) {
            const oldest = prefetched.keys().next().value;
            if (oldest !== undefined) prefetched.delete(oldest);
        }
    };

    const clearPrefetch = (href?: string): void => {
        if (href === undefined) {
            prefetched.clear();
            return;
        }
        const url = sameOriginUrl(href);
        if (url) prefetched.delete(url.pathname + url.search);
    };

    const takePrefetched = (pathAndSearch: string): Promise<LoadResult> | null => {
        const hit = prefetched.get(pathAndSearch);
        if (!hit) return null;
        prefetched.delete(pathAndSearch);
        // The server may answer differently depending on the page a navigation starts from.
        return hit.from === from() && Date.now() - hit.at <= data.navigation.prefetchTtl ? hit.result : null;
    };

    const routes = compileRoutes(data.routes);
    const isPage = (pathname: string): boolean => routes.some((re) => re.test(pathname));

    return { data, adapter, loadComponent, load, prefetch, clearPrefetch, takePrefetched, isPage, shown, loadedFrom, page, loading, announce: createAnnouncer() };
}

/* ------------------------------------------------------------------------------------------ */
/* <KustoApp>: the router around the current page                                             */
/* ------------------------------------------------------------------------------------------ */

/** The browser is on its way back to the entry of a guarded page (see `goHome` in KustoApp). */
interface Hold {
    /** Position of that entry, if the browser tells. */
    home: number | null;
    /** Its position by our own count. */
    index: number;
    /** Distance of the `history.go()` under way. */
    request: number;
    tries: number;
    done: (home: boolean) => void;
    timer?: ReturnType<typeof setTimeout>;
}

/** Imperative handle the document-level listeners (anchor clicks) use. */
interface AppHandle {
    reload(): Promise<void>;
    setUrl(to: string, options?: SetUrlOptions): void;
    navigate(to: To, usr: unknown, replace: boolean, source: NavSource, preventScrollReset?: boolean): void;
}

interface KustoAppProps {
    rt: Runtime;
    page: string;
    Component: PageComponent;
    props: Record<string, unknown>;
    css: string[];
    App: PageComponent | null;
    visit: string;
    handle: { current: AppHandle | null };
    late: LateValues;
    root: HTMLElement;
}

function KustoApp({ rt, page, Component, props, css, App, visit, handle, late, root }: KustoAppProps): React.ReactElement {
    const [view, setView] = React.useState<ViewState>(() => ({
        page,
        Component,
        props,
        css,
        location: windowLocation(),
        action: NavigationType.Pop,
        scroll: null,
        mount: 0,
        fetched: false,
        visit,
        owned: false,
        ephemeral: rt.data.ephemeral === true,
        live: !!rt.data.deferred,
    }));
    // Where the page was scrolled to at the last scroll event. A #fragment jump has already moved the
    // page (WebKit, scripts) when popstate arrives, but its scroll event has not fired yet.
    const settled = React.useRef<[number, number]>([0, 0]);
    const [pending, setPending] = React.useState<KustoNavigation>(IDLE_NAVIGATION);
    // The latest view, set together with setView(): a second popstate can come before React has rendered.
    const current = React.useRef(view);
    /** What entries remember that cannot be in their `history.state`. */
    const adopted = React.useRef(new Map<string, EntryMemo>());
    // Only the latest navigation may commit; superseded loads are aborted or ignored.
    const seq = React.useRef(0);
    const inflight = React.useRef<AbortController | null>(null);

    // Position of the entry on screen among this document's entries, to undo a guarded Back.
    const index = React.useRef(entryIndex());
    /** Steps of the traversal behind the current popstate, from browsers with the Navigation API. */
    const traversal = React.useRef<number | null>(null);
    /** Steps from the entry of the page on screen to the browser's current one (while Back loads); `null`: unknown. */
    const away = React.useRef<number | null>(0);
    /** Set while the browser returns to the entry of a guarded page. `home`: its position, if known. */
    const holding = React.useRef<Hold | null>(null);
    /** The visitor agreed to the next Back or Forward. */
    const pass = React.useRef(false);
    /** Page and URL an entry's props came from. Kept in memory only: the URL may hold a token the page removed. */
    const sources = React.useRef(new Map<string, { page: string; url: string }>());
    // Counts page loads, so an answer to reload() for an earlier page is dropped.
    const epoch = React.useRef(0);
    const reloads = React.useRef<{ id: number; ctrl: AbortController | null }>({ id: 0, ctrl: null });
    /** Ends {@link scrollWhileArriving}. */
    const stopScrolling = React.useRef<Cleanup | null>(null);

    /** Remember in memory only what an entry shows. */
    const adopt = (key: string, memo: EntryMemo): void => {
        const memos = adopted.current;
        memos.delete(key);
        memos.set(key, memo);
        if (memos.size > ADOPT_LIMIT) memos.delete(memos.keys().next().value!);
    };
    /** Keep what an entry shows. Returned is what goes into its `history.state`, unless that must not or cannot hold it. */
    const keep = (key: string, memo: EntryMemo, ephemeral: boolean): EntryMemo | undefined => {
        if (ephemeral) return undefined;
        if (!memo.live) return memo;
        adopt(key, memo);
        return undefined;
    };

    const startLoad = (): number => {
        stopScrolling.current?.();
        inflight.current?.abort();
        inflight.current = null;
        rt.loading.current = null;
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
            const target = url.pathname + url.search;
            // Keeps the page on screen as it is: a #fragment, or the URL already shown.
            const stays = (): boolean =>
                target === rt.shown.current &&
                (target === window.location.pathname + window.location.search || (source === 'router' && !!url.hash));
            const go = (confirmed: boolean): void => {
                const id = startLoad();
                const loc: Location = {
                    pathname: url.pathname,
                    search: url.search,
                    hash: url.hash,
                    state: usr === undefined ? null : usr,
                    key: createKey(),
                };
                // The page may have changed the URL itself (setUrl, history.pushState for a folder, a
                // filter, ...): the address bar then differs from the URL this page was loaded for.
                const here = window.location.pathname + window.location.search;
                // Navigating to the URL already on screen replaces its entry (no duplicate history).
                const replace = replaceEntry || (target === here && loc.hash === window.location.hash);
                // Going back to the page's own URL from such a state must bring back the page as it
                // starts, but its state would survive new props. So it starts over.
                const remount =
                    target !== here && (target === rt.shown.current || (current.current.owned && target === rt.loadedFrom.current));
                const action = replace ? NavigationType.Replace : NavigationType.Push;

                const commit = (next: NavPayload | null, NextComponent: PageComponent | null): void => {
                    const prev = current.current;
                    const samePage = !next && target === rt.shown.current;
                    saveScroll(prev.location.key);
                    const nextIndex = index.current + (replace ? 0 : 1);
                    // A client-only route's entry has no visit: Back onto the page asks the server.
                    const visit = next ? createKey() : samePage ? prev.visit : '';
                    const memo = next ? memoOf(next) : memoOfView(prev);
                    const ephemeral = !next && prev.ephemeral;
                    const owned = samePage && prev.owned;
                    const entry = entryState({ usr: loc.state, key: loc.key, idx: nextIndex, visit, own: owned, at: target }, keep(loc.key, memo, ephemeral));
                    try {
                        if (replace) window.history.replaceState(entry, '', absolute(fullPath(loc)));
                        else window.history.pushState(entry, '', absolute(fullPath(loc)));
                    } catch (error) {
                        // State that cannot be cloned, or a browser limit on size or call rate.
                        console.error('[kusto-react] The browser refused the history entry; loading the document instead.', error);
                        leave(absolute(fullPath(loc)));
                        return;
                    }
                    index.current = nextIndex;
                    away.current = 0;
                    holding.current = null;
                    if (next && typeof next.title === 'string') document.title = next.title;
                    if (next) {
                        applyPageStyles(memo.css ?? []);
                        epoch.current++;
                        rt.loadedFrom.current = target;
                    }
                    rt.shown.current = target;
                    rt.page.current = memo.page;
                    sources.current.set(loc.key, { page: memo.page, url: rt.loadedFrom.current });
                    let scroll: ScrollIntent | null;
                    if (preventScrollReset) scroll = loc.hash ? { type: 'hash', hash: loc.hash, orTop: false } : null;
                    else if (next) scroll = loc.hash ? { type: 'hash', hash: loc.hash, orTop: true } : { type: 'top' };
                    else scroll = loc.hash ? { type: 'hash', hash: loc.hash, orTop: false } : null;
                    current.current = {
                        page: memo.page,
                        Component: NextComponent ?? prev.Component,
                        props: memo.props,
                        css: memo.css ?? [],
                        location: loc,
                        action,
                        scroll,
                        mount: prev.mount + (next && remount ? 1 : 0),
                        fetched: !!next || prev.fetched,
                        visit,
                        owned,
                        ephemeral,
                        live: !!memo.live,
                    };
                    setView(current.current);
                    setPending(IDLE_NAVIGATION);
                    if (next) rt.announce(document.title || loc.pathname);
                };

                const leave = (href: string): void => {
                    // The browser shows its own progress from here, or starts a download and stays.
                    setPending(IDLE_NAVIGATION);
                    // A download keeps this page: with its own URL, not the one a Back in progress had reached.
                    goHome(() => {
                        if (confirmed) __allowUnload();
                        if (replace) rt.adapter.replace(href);
                        else rt.adapter.assign(href);
                    });
                };

                // Same document URL (hash-only change): nothing to load.
                if (stays()) {
                    commit(null, null);
                    return;
                }

                rt.loading.current = target;
                setPending({ state: 'loading', location: { pathname: loc.pathname, search: loc.search, hash: loc.hash } });
                let result = rt.takePrefetched(target);
                if (!result) {
                    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                    inflight.current = ctrl;
                    result = rt.load(target, ctrl?.signal);
                }
                /** Swap the page. Work the visitor started while it was loading is asked about too. */
                const swap = (payload: NavPayload | null, Next: PageComponent | null): void => {
                    if (confirmed || !payload || !__isGuarded()) {
                        commit(payload, Next);
                        return;
                    }
                    setPending(IDLE_NAVIGATION);
                    const ifLatest = (then: () => void) => () => {
                        if (id === seq.current) then();
                    };
                    goHome(ifLatest(() => askToLeave(ifLatest(() => commit(payload, Next)))));
                };
                result.then(
                    (r) => {
                        if (id !== seq.current) return;
                        inflight.current = null;
                        rt.loading.current = null;
                        if (r.kind === 'page') swap(r.payload, r.Component);
                        // A 404 for a URL a GET_REACT route owns is that page's own answer (the record is
                        // gone): show it, don't keep the old page under the new URL.
                        else if (r.kind === 'notFound' && source === 'router' && !rt.isPage(loc.pathname)) swap(null, null);
                        else leave(r.kind === 'hard' ? r.url + loc.hash : absolute(fullPath(loc)));
                    },
                    (error) => {
                        if (id !== seq.current || isAbortError(error)) return;
                        rt.loading.current = null;
                        leave(absolute(fullPath(loc)));
                    },
                );
            };
            if (!stays() && __isGuarded()) askToLeave(() => go(true));
            else go(false);
        },
        // rt and the state setters are stable for the app's lifetime.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [],
    );

    const reload = React.useCallback(async (): Promise<void> => {
        rt.clearPrefetch(); // whatever made this page stale may have changed the others too
        reloads.current.ctrl?.abort();
        const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const id = reloads.current.id + 1;
        reloads.current = { id, ctrl };
        const startedAt = epoch.current;
        // Also when Back or Forward has moved on: history.state then belongs to another entry.
        const stale = (): boolean => id !== reloads.current.id || startedAt !== epoch.current || away.current !== 0;
        if (stale()) return;
        // A client-only route is not a URL the server knows: ask for the page it belongs to.
        const here = window.location.pathname + window.location.search;
        const urls = [...new Set([rt.isPage(window.location.pathname) ? here : rt.loadedFrom.current, rt.loadedFrom.current])];
        let r: LoadResult | null = null;
        for (const url of urls) {
            try {
                r = await rt.load(url, ctrl?.signal, true);
            } catch (error) {
                if (stale() || isAbortError(error)) return;
                throw error;
            }
            if (stale()) return;
            if (r.kind === 'hard' && r.failed) throw new Error('[kusto-react] reload(): the server did not answer with the page.');
            // The page may show a URL that belongs to another page (an item opened in an overlay, see
            // setUrl). Its own props then come from the URL it was loaded from.
            if (r.kind === 'page' && r.payload.page === current.current.page) break;
        }
        if (!r || r.kind !== 'page') {
            rt.adapter.reload();
            return;
        }
        const { payload, Component: Next } = r;
        const apply = (): void => {
            if (stale()) return;
            const cur = current.current;
            const memo = memoOf(payload);
            if (!cur.ephemeral) {
                try {
                    window.history.replaceState({ ...(window.history.state ?? {}), kusto: keep(cur.location.key, memo, false) }, '');
                } catch {
                    /* call-rate limit: Back onto this entry asks the server anyway */
                }
            }
            if (typeof payload.title === 'string') document.title = payload.title;
            applyPageStyles(memo.css ?? []);
            rt.page.current = memo.page;
            const next: ViewState = { ...cur, page: memo.page, Component: Next, props: memo.props, css: memo.css ?? [], scroll: null, fetched: true, live: !!memo.live };
            current.current = next; // a setUrl() before React renders builds on this one
            setView(next);
        };
        // The URL now shows another page (e.g. a sign-in form): that is leaving this one.
        if (payload.page !== current.current.page && __isGuarded()) askToLeave(apply);
        else apply();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /* -- Holding a guarded page. Back and Forward have already moved when popstate arrives. -- */

    /** Ask the guards. An answer that comes after the page was replaced no longer counts. */
    const askToLeave = (leave: () => void): void => {
        const asked = epoch.current;
        __askToLeave(() => {
            if (asked === epoch.current) leave();
        });
    };

    /** The page is on its own entry again: ask, and repeat the `steps` once agreed. */
    const ask = (steps: number, href: string): void => {
        const from = { index: index.current, at: navigationIndex() };
        // How far the browser has moved since, e.g. by setUrl() while the dialog was open. Each count misses
        // something: ours entries the app made itself, the browser's those beyond its limit (50 in Chromium).
        const moved = (): number => {
            const at = navigationIndex();
            const counts = [index.current - from.index, at === null || from.at === null ? 0 : at - from.at];
            return Math.abs(counts[0]) >= Math.abs(counts[1]) ? counts[0] : counts[1];
        };
        askToLeave(() => {
            const distance = moved();
            // New entries replaced the ones ahead, so Forward has nothing left to go to.
            if (steps > 0 && distance > 0) {
                navigate(href, undefined, false, 'anchor');
                return;
            }
            pass.current = true;
            window.history.go(steps - distance);
        });
    };

    /** Give the page's URL a new entry, when its own cannot be reached. The draft matters more than the forward history. */
    const putBack = (): void => {
        const prev = current.current;
        const { location: loc } = prev;
        const entry = { usr: loc.state, key: loc.key, idx: index.current + 1, visit: prev.visit, own: prev.owned, at: loc.pathname + loc.search };
        const memo = keep(loc.key, memoOfView(prev), prev.ephemeral);
        try {
            window.history.pushState(entryState(entry, memo), '', absolute(fullPath(loc)));
        } catch {
            return; // refused by the browser: the page stays, under the wrong URL
        }
        index.current++;
        away.current = 0;
    };

    /**
     * Look after `delay` whether the browser is back on the page's entry, unless popstate tells first.
     * `stalled`: our own step should have arrived by then.
     */
    const returnHome = (held: Hold, delay: number, stalled: boolean): void => {
        clearTimeout(held.timer);
        held.timer = setTimeout(() => {
            if (holding.current === held) checkHome(held, stalled);
        }, delay);
    };

    /** The current entry is the page's own. The app may have replaced its state (to remove private props, say). */
    const onOwnEntry = (held: Hold): boolean => {
        const at = navigationIndex();
        if (held.home !== null && at !== null) return at === held.home;
        const st = window.history.state as { key?: unknown } | null;
        if (st && typeof st.key === 'string') return st.key === current.current.location.key;
        return window.location.pathname + window.location.search === rt.shown.current;
    };

    /** Continue if the browser is back on the page's entry; else go the rest of the way. */
    const checkHome = (held: Hold, stalled = false): void => {
        clearTimeout(held.timer);
        const home = onOwnEntry(held);
        if (!home) {
            const at = navigationIndex();
            const rest = held.home === null || at === null ? away.current : at - held.home;
            if (rest && !stalled && held.tries++ < 5) {
                held.request = -rest;
                window.history.go(-rest);
                returnHome(held, 1000, true);
                return;
            }
        }
        if (home) index.current = held.index;
        else putBack();
        holding.current = null;
        away.current = 0;
        held.done(home);
    };

    /**
     * Back or Forward has moved off the entry of the page on screen, and the page stays for now: return to
     * it. `done` gets whether its own entry was reached; else its URL has a new one.
     */
    const goHome = (done: (home: boolean) => void): void => {
        const steps = away.current;
        if (steps === 0) {
            done(true);
        } else if (steps === null) {
            // Unknown distance: an entry the app made, in a browser without the Navigation API.
            putBack();
            done(false);
        } else {
            const at = navigationIndex();
            const held: Hold = { home: at === null ? null : at - steps, index: index.current - steps, request: -steps, tries: 0, done };
            holding.current = held;
            window.history.go(-steps);
            returnHome(held, 1000, true);
        }
    };

    /** Keep a guarded page that Back or Forward was about to replace, and ask. */
    const hold = (): void => {
        startLoad(); // whatever was loading must not replace the page while the visitor decides
        setPending(IDLE_NAVIGATION);
        const steps = away.current;
        const href = window.location.pathname + window.location.search + window.location.hash;
        goHome((home) => ask(home ? steps! : -1, href));
    };

    const setUrl = React.useCallback((to: string, options: SetUrlOptions = {}): void => {
        const url = sameOriginUrl(to);
        if (!url) {
            console.error(`[kusto-react] setUrl("${to}"): not a URL of this site.`);
            return;
        }
        // Back or Forward is under way: the address bar already belongs to the next page.
        if (away.current !== 0) return;
        const prev = current.current;
        const loc: Location = {
            pathname: url.pathname,
            search: url.search,
            hash: url.hash,
            state: options.state === undefined ? null : options.state,
            key: options.replace ? prev.location.key : createKey(),
        };
        const visit = prev.visit || createKey();
        const nextIndex = index.current + (options.replace ? 0 : 1);
        const memo = keep(loc.key, memoOfView(prev), prev.ephemeral);
        const entry = entryState({ usr: loc.state, key: loc.key, idx: nextIndex, visit, own: true, at: loc.pathname + loc.search }, memo);
        if (!options.replace) saveScroll(prev.location.key);
        try {
            if (options.replace) window.history.replaceState(entry, '', absolute(fullPath(loc)));
            else window.history.pushState(entry, '', absolute(fullPath(loc)));
        } catch (error) {
            console.error('[kusto-react] setUrl(): the browser refused the history entry.', error);
            return;
        }
        index.current = nextIndex;
        rt.shown.current = loc.pathname + loc.search;
        sources.current.set(loc.key, { page: prev.page, url: rt.loadedFrom.current });
        const next: ViewState = {
            ...prev,
            location: loc,
            action: options.replace ? NavigationType.Replace : NavigationType.Push,
            scroll: null,
            visit,
            owned: true,
        };
        current.current = next; // a second call before React renders builds on this one
        setView(next);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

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

    // Set while rendering: a page may call setUrl() or reload() in its first effect, which runs before
    // the ones here.
    handle.current = { navigate, reload, setUrl };
    React.useEffect(() => {
        handle.current = { navigate, reload, setUrl };
        return () => {
            handle.current = null;
        };
    }, [handle, navigate, reload, setUrl]);

    // Restore the scroll position on a reload / back-forward into this document.
    React.useLayoutEffect(() => {
        const key = current.current.location.key;
        const navType = (performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined)?.type;
        if (navType === 'reload' || navType === 'back_forward') {
            const pos = savedScroll(key);
            if (pos) stopScrolling.current = scrollWhileArriving(root, pos);
        }
        return () => stopScrolling.current?.();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    React.useEffect(() => {
        keep(view.location.key, memoOfView(view), view.ephemeral); // boot() has done the rest for this entry
        late.onBroken((promises) => {
            const cur = current.current;
            if (cur.fetched) return; // a later page, or newer props, which do not wait for the document
            current.current = { ...cur, props: { ...cur.props, ...promises }, scroll: null };
            setView(current.current);
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Back/forward: the URL has already changed, so load what lives there and swap it in.
    React.useEffect(() => {
        const onPop = (): void => {
            const steps = traversal.current;
            traversal.current = null;
            const st = window.history.state as Record<string, unknown> | null;
            const targetIndex = typeof st?.idx === 'number' ? st.idx : null;
            const step = steps ?? (targetIndex === null ? null : targetIndex - index.current);
            away.current = away.current === null || step === null ? null : away.current + step;
            index.current = targetIndex ?? index.current + (step ?? 0);

            const held = holding.current;
            if (held) {
                // Our step back to the page's entry (see goHome), or another Back pressed right after the first
                // one. The browser may drop ours then, so look again shortly.
                if (step !== null && step !== held.request) returnHome(held, 100, false);
                else checkHome(held);
                return;
            }
            const prev = current.current;
            const loc = windowLocation();
            const target = loc.pathname + loc.search;
            // An entry of the page instance on screen (see setUrl): only the URL changes. `at` tells it
            // from an entry the app made with a copy of history.state.
            const sameVisit = !!prev.visit && st?.visit === prev.visit && st.at === target;
            const samePage = sameVisit || target === rt.shown.current;

            const passed = pass.current;
            pass.current = false;
            if (!passed && !samePage && __isGuarded()) {
                hold();
                return;
            }

            const id = startLoad();
            // An entry this runtime created has a key; a plain #fragment link's entry has none, and
            // the browser has already scrolled to its target, so leave scrolling alone then.
            const ours = !!st && typeof st.key === 'string';
            if (ours || target !== rt.shown.current) {
                saveScroll(prev.location.key);
            } else {
                // An entry the browser made on this page (a #fragment jump).
                saveScroll(prev.location.key, settled.current);
                if (st === null || Object.getPrototypeOf(st) === Object.prototype) {
                    // Give it a key, so Back can restore its scroll position. What it shows is only kept
                    // in memory: an app may have removed private props from history.state on purpose.
                    loc.key = createKey();
                    adopt(loc.key, memoOfView(prev));
                    sources.current.set(loc.key, { page: prev.page, url: rt.loadedFrom.current });
                    // Not on the way back to an entry whose state the app has removed.
                    if (step === null && loc.hash !== prev.location.hash && loc.hash) index.current++;
                    try {
                        window.history.replaceState({ ...(st ?? {}), key: loc.key, idx: index.current, visit: prev.visit, own: prev.owned, at: target }, '');
                    } catch {
                        /* call-rate limit: this entry just has no saved position */
                    }
                }
            }
            // The same entry again is a repeated click on its own #fragment link, not Back or Forward.
            const repeated = loc.key === prev.location.key && target === rt.shown.current;
            const scroll: ScrollIntent | null =
                ours && !repeated && (!samePage || savedScroll(loc.key)) ? { type: 'restore', key: loc.key } : null;
            /** `source`: the URL a page to swap in was loaded from. */
            const show = (memo: EntryMemo | null, Next: PageComponent | null, source: string): void => {
                const swap = !!(memo && Next);
                if (memo && typeof memo.title === 'string') document.title = memo.title;
                let visit = sameVisit || target === rt.shown.current ? prev.visit : '';
                if (swap) {
                    applyPageStyles(memo!.css ?? []);
                    epoch.current++;
                    rt.loadedFrom.current = source;
                    if (ours) sources.current.set(loc.key, { page: memo!.page, url: source });
                    // The page was loaded for this entry: other entries of its earlier visit ask the server.
                    visit = createKey();
                    // The state of an entry the app made is the app's.
                    if (ours) {
                        try {
                            window.history.replaceState({ ...window.history.state, visit, own: false, at: target }, '');
                        } catch {
                            /* call-rate limit: Back onto this entry asks the server */
                        }
                    }
                }
                away.current = 0;
                rt.shown.current = target;
                rt.page.current = swap ? memo!.page : prev.page;
                current.current = {
                    page: swap ? memo!.page : prev.page,
                    Component: Next ?? prev.Component,
                    props: swap ? memo!.props : prev.props,
                    css: swap ? memo!.css ?? [] : prev.css,
                    location: loc,
                    action: NavigationType.Pop,
                    scroll,
                    mount: prev.mount,
                    fetched: swap || prev.fetched,
                    visit,
                    owned: swap ? false : sameVisit ? st?.own === true : prev.owned,
                    ephemeral: swap ? false : prev.ephemeral,
                    live: swap ? !!memo!.live : prev.live,
                };
                setView(current.current);
                setPending(IDLE_NAVIGATION);
                if (Next && memo && memo.page !== prev.page) rt.announce(document.title || loc.pathname);
            };
            if (samePage) {
                show(null, null, target);
                return;
            }
            /** Leave the page. Work the visitor started while the next one was loading is asked about too. */
            const settle = (finish: () => void): void => {
                if (id !== seq.current) return;
                if (passed || !__isGuarded()) finish();
                else hold();
            };
            const loadDocument = (url?: string): void => {
                if (passed) __allowUnload();
                if (url === undefined) rt.adapter.reload();
                else rt.adapter.replace(url);
            };
            // Not a server page (client-only route): show the page this entry was showing.
            const restoreEntry = (): void => {
                const memo = entryMemo() ?? adopted.current.get(loc.key) ?? null;
                const source = sources.current.get(loc.key);
                if (memo) {
                    Promise.all([rt.loadComponent(memo.page), ensureStyles(memo.css)]).then(
                        ([Next]) => settle(() => show(memo, Next, source?.url ?? target)),
                        () => settle(() => loadDocument()),
                    );
                } else if (source ? source.page !== prev.page : st?.at === target) {
                    // Its props were not kept (see BootData.ephemeral), or only in the memory of an earlier
                    // document (see EntryMemo.live), so that page must be loaded again.
                    settle(() => loadDocument(source && absolute(source.url)));
                } else {
                    settle(() => show(null, null, target));
                }
            };
            setPending({ state: 'loading', location: { pathname: loc.pathname, search: loc.search, hash: loc.hash } });
            const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            inflight.current = ctrl;
            rt.load(target, ctrl?.signal).then(
                (r) => {
                    if (id !== seq.current) return;
                    inflight.current = null;
                    if (r.kind === 'page') {
                        settle(() => show(memoOf(r.payload), r.Component, target));
                    } else if (r.kind === 'notFound') {
                        restoreEntry();
                    } else {
                        settle(() => loadDocument());
                    }
                },
                (error) => {
                    if (!isAbortError(error)) settle(() => loadDocument());
                },
            );
        };
        const onPageHide = (): void => saveScroll(current.current.location.key);
        // Back into a frozen document: the navigation that left it is over.
        const onPageShow = (e: PageTransitionEvent): void => {
            if (e.persisted) setPending(IDLE_NAVIGATION);
        };
        const onScroll = (): void => {
            settled.current = [window.scrollX, window.scrollY];
        };
        onScroll();
        // Fires before popstate and knows the exact distance, also across entries the app made itself.
        const nav = (window as unknown as { navigation?: NavigationApi }).navigation;
        const onEntryChange = (e: Event): void => {
            const { navigationType, from } = e as Event & { navigationType?: string; from?: { index: number } };
            const to = nav?.currentEntry?.index;
            traversal.current = navigationType === 'traverse' && from && to !== undefined && from.index >= 0 ? to - from.index : null;
        };
        nav?.addEventListener?.('currententrychange', onEntryChange);
        // A click right after scrolling can come before the scroll event.
        document.addEventListener('click', onScroll, true);
        window.addEventListener('popstate', onPop);
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);
        window.addEventListener('scroll', onScroll, { passive: true });
        return () => {
            clearTimeout(holding.current?.timer);
            holding.current = null;
            nav?.removeEventListener?.('currententrychange', onEntryChange);
            window.removeEventListener('popstate', onPop);
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onPageShow);
            window.removeEventListener('scroll', onScroll);
            document.removeEventListener('click', onScroll, true);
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

    const onCrash = (): void => {
        // Shown by a client-side navigation: load the document, so the visitor gets what the
        // server has for this URL (also right after a deploy). Not for a client-only route,
        // which the server would answer with its 404 page.
        if (view.fetched && rt.isPage(view.location.pathname) && mayReload()) rt.adapter.reload();
    };
    // Layouts and the app component stay mounted while the next page uses the same ones. The server
    // renderer (serverBundle.ts) builds the same tree.
    const around = { page: view.page, pageProps: view.props };
    // key: a different page remounts; the same page under a new URL just gets new props.
    let content: React.ReactElement = React.createElement(view.Component, { ...view.props, key: `${view.page}:${view.mount}` });
    for (const Layout of layoutsOf(view.Component).reverse()) content = React.createElement(Layout, around, content);
    content = React.createElement(PageBoundary, { view, onError: onCrash }, content);
    // A second boundary for the app component itself. A page that throws leaves it on screen.
    if (App) content = React.createElement(PageBoundary, { view, onError: onCrash }, React.createElement(App, around, content));
    return React.createElement(
        Router,
        { location: view.location, navigationType: view.action, navigator },
        React.createElement(KustoNavigationContext.Provider, { value: pending }, content),
    );
}

/** `Page.layout`: one component or a list, outermost first. */
function layoutsOf(Component: PageComponent): PageComponent[] {
    const layout = (Component as { layout?: PageComponent | PageComponent[] }).layout;
    return layout ? ([] as PageComponent[]).concat(layout) : [];
}

/** `history.state` of an entry this runtime creates. */
function entryState(
    entry: { usr: unknown; key: string; idx: number; visit: string; own: boolean; at: string },
    memo: EntryMemo | undefined,
): Record<string, unknown> {
    return { ...entry, ...(memo ? { kusto: memo } : {}) };
}

const RELOAD_STORE = 'kusto-react:reload';
const RELOAD_WINDOW = 30_000;

/**
 * Whether a crashed page may load its document now. At most once per URL path in a while: a page
 * that navigates itself on mount and then crashes would otherwise reload forever.
 */
function mayReload(): boolean {
    try {
        const last = JSON.parse(window.sessionStorage.getItem(RELOAD_STORE) ?? 'null') as { path?: string; at?: number } | null;
        const path = window.location.pathname;
        if (last && last.path === path && Date.now() - Number(last.at) < RELOAD_WINDOW) return false;
        window.sessionStorage.setItem(RELOAD_STORE, JSON.stringify({ path, at: Date.now() }));
        return true;
    } catch {
        return false; // no storage, no way to notice a loop
    }
}

interface PageBoundaryProps {
    view: ViewState;
    onError(): void;
    children?: React.ReactNode;
}

/**
 * Contains a page that throws while rendering. Without it React unmounts the whole app, router
 * included, and Back, Forward and links would do nothing on a blank screen. The next navigation
 * renders normally again.
 */
class PageBoundary extends React.Component<PageBoundaryProps, { view: ViewState; failed: boolean }> {
    state = { view: this.props.view, failed: false };

    static getDerivedStateFromError(): { failed: boolean } {
        return { failed: true };
    }

    static getDerivedStateFromProps(props: PageBoundaryProps, state: { view: ViewState }): { view: ViewState; failed: boolean } | null {
        return props.view === state.view ? null : { view: props.view, failed: false };
    }

    componentDidCatch(error: unknown): void {
        // Still an uncaught error for the page's monitoring (window 'error' event), as without a boundary.
        if (typeof reportError === 'function') reportError(error);
        this.props.onError();
    }

    render(): React.ReactNode {
        return this.state.failed ? null : this.props.children;
    }
}

/** A link to a place in the document on screen (`#x`, `#`): the browser handles it best. */
function isFragmentOfHere(url: URL): boolean {
    return url.href.includes('#') && url.pathname === window.location.pathname && url.search === window.location.search;
}

function fullPath(loc: Pick<Location, 'pathname' | 'search' | 'hash'>): string {
    return loc.pathname + loc.search + loc.hash;
}

/* ------------------------------------------------------------------------------------------ */
/* Document-level listeners: prefetch on intent, optional plain-anchor interception           */
/* ------------------------------------------------------------------------------------------ */

const HOVER_DELAY = 65;
/** A finger that rests this long is a tap or a press, not the start of a scroll. */
const TOUCH_DELAY = 80;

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
    const after = (delay: number) => (e: Event): void => {
        const url = candidate(e.target);
        if (!url) return;
        cancel();
        timer = setTimeout(() => rt.prefetch(url), delay);
    };
    const removers = [
        listen(document, 'mouseover', after(HOVER_DELAY)),
        listen(document, 'mouseout', cancel),
        listen(document, 'focusin', (e) => {
            const url = candidate(e.target);
            if (url) rt.prefetch(url);
        }),
        listen(document, 'touchstart', after(TOUCH_DELAY), { passive: true }),
        listen(document, 'touchmove', cancel, { passive: true }),
        listen(document, 'touchcancel', cancel, { passive: true }),
        // The click loads the page itself. A timer that fires after it would run props() a second time.
        listen(document, 'click', cancel, { capture: true }),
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
        if (isFragmentOfHere(hit.url)) return; // keeps :target, hashchange and focus working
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

function readBootData(root: HTMLElement | null): BootData | null {
    // Only the shell's own block counts. HTML a page shows (a comment, an article) comes earlier in
    // the document and may contain an element with the same id, which must not choose page and props.
    const el = Array.from(document.querySelectorAll(`script[id="${DATA_ELEMENT_ID}"][type="application/json"]`)).find(
        (node) => !root?.contains(node),
    );
    if (!el) return null;
    try {
        return JSON.parse(el.textContent ?? '') as BootData;
    } catch {
        return null;
    }
}

/**
 * A page may change while a part of it is still to come. React 18 reports that as an error nobody caught,
 * but all it means is that the browser renders that part itself.
 */
function reportRecovered(error: unknown): void {
    if (/received an update before it finished hydrating|React error #421;/.test(String(error))) return;
    if (typeof reportError === 'function') reportError(error); // as React does without this function
    else console.error(error);
}

/**
 * Mount the page named in the boot data and start client-side navigation. Resolves to a function
 * that unmounts the app and removes every listener it installed.
 */
export async function boot(opts: BootOptions): Promise<Cleanup> {
    const noop: Cleanup = () => undefined;
    const root = opts.root ?? document.getElementById('root');
    const data = opts.data ?? readBootData(root);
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
    const late = receiveLate(data.deferred ?? {}, data.stream);

    if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual';
    // Give the document's own entry a key (scroll restoration) and record the page it shows, so
    // Back onto it from a client-only route can restore it (see commit in KustoApp).
    const st = window.history.state as Record<string, unknown> | null;
    const base = st && typeof st === 'object' ? st : {};
    const visit = createKey();
    const memo = { page: data.page, props: data.props ?? {}, title: document.title, css: cssList(data.css) };
    window.history.replaceState(
        {
            ...base,
            key: typeof base.key === 'string' && base.key ? base.key : createKey(),
            idx: entryIndex(),
            visit,
            own: false,
            at: window.location.pathname + window.location.search,
            kusto: data.ephemeral || data.deferred ? undefined : memo,
        },
        '',
    );
    const cleanups: Cleanup[] = [late.stop];
    if (data.dev) cleanups.push(installDevClient(data.dev.events, adapter));
    const dispose: Cleanup = () => {
        while (cleanups.length) cleanups.pop()!();
    };

    // Before any page code runs: a module may read a value while it loads.
    __setPublicEnv(data.env ?? {});
    const rt = createRuntime(opts.loaders, data, adapter);
    let Component: PageComponent;
    let App: PageComponent | null = null;
    let failed = `page "${data.page}" was not found in the client bundle`;
    try {
        const [page, app] = await Promise.all([rt.loadComponent(data.page), opts.app?.()]);
        Component = page;
        failed = 'the app component could not be loaded';
        if (opts.app) {
            App = defaultExport(app);
            if (!App) throw new Error('the app component has no default export');
        }
    } catch (error) {
        console.error(`[kusto-react] Could not load page "${data.page}".`, error);
        // Server-rendered markup is still useful without JS; only replace an empty root.
        if (!data.ssr) root.textContent = `Kusto React: ${failed}.`;
        return dispose;
    }

    const handle: { current: AppHandle | null } = { current: null };
    __setRuntime({
        prefetch: rt.prefetch,
        clearPrefetch: rt.clearPrefetch,
        reload: () => handle.current?.reload() ?? Promise.resolve(),
        setUrl: (to, options) => handle.current?.setUrl(to, options),
    });
    cleanups.push(() => __setRuntime(null));
    if (data.navigation.prefetch) cleanups.push(installPrefetch(rt));
    if (data.navigation.anchors) cleanups.push(installAnchorInterception(rt, handle));

    // KustoApp renders no DOM of its own, so SSR markup (StaticRouter > Page) hydrates cleanly.
    const element = React.createElement(KustoApp, {
        rt,
        page: data.page,
        Component,
        props: { ...data.props, ...late.promises() },
        css: cssList(data.css),
        App,
        visit,
        handle,
        late,
        root,
    });
    const blocked = data.stream !== undefined && !w[INLINE_FLAG];
    if (blocked) {
        console.warn(
            '[kusto-react] A Content-Security-Policy the server does not know of (from a proxy?) blocks the inline scripts of this page, ' +
                'so its late parts are rendered in the browser. Use ssr: true if the policy has to stay.',
        );
    }
    const hydrate = data.ssr && !blocked;
    const options = data.stream === undefined ? undefined : { onRecoverableError: reportRecovered };
    const reactRoot = hydrate ? hydrateRoot(root, element, options) : createRoot(root);
    if (!hydrate) reactRoot.render(element);
    cleanups.push(() => reactRoot.unmount());
    return dispose;
}
