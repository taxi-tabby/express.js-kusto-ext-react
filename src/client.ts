/**
 * Browser-side API for pages: `import { useKustoNavigation, prefetch } from '@expressjs-kusto/react/client'`.
 *
 * The bundler resolves this module to one file for both the runtime and the pages, so they share
 * one React context. It is also safe to import during SSR: the hooks then report an idle state.
 */
import * as React from 'react';

export type KustoNavigationState = 'idle' | 'loading';

/** The URL a client-side navigation is loading. */
export interface KustoPendingLocation {
    pathname: string;
    search: string;
    hash: string;
}

export interface KustoNavigation {
    /** `loading` while the next page's data and code are being fetched. */
    state: KustoNavigationState;
    /** Where the in-flight navigation is going, or `null` when idle. */
    location: KustoPendingLocation | null;
}

const IDLE: KustoNavigation = Object.freeze({ state: 'idle', location: null }) as KustoNavigation;

/** @internal Provided by the runtime around the current page. */
export const KustoNavigationContext = React.createContext<KustoNavigation>(IDLE);
KustoNavigationContext.displayName = 'KustoNavigation';

/** @internal */
export const IDLE_NAVIGATION = IDLE;

/**
 * State of the client-side navigation in progress, e.g. to show a progress bar:
 *
 *   const nav = useKustoNavigation();
 *   return nav.state === 'loading' ? <TopBar /> : null;
 */
export function useKustoNavigation(): KustoNavigation {
    return React.useContext(KustoNavigationContext);
}

interface RuntimeApi {
    prefetch(href: string): void;
    clearPrefetch(href?: string): void;
    reload(): Promise<void>;
    setUrl(to: string, options?: SetUrlOptions): void;
}
let runtime: RuntimeApi | null = null;

/** @internal Registered by the runtime once it boots. */
export function __setRuntime(impl: RuntimeApi | null): void {
    runtime = impl;
}

/**
 * Warm up a same-origin `GET_REACT` page (its data and code) so navigating there is instant.
 * Links are prefetched on hover automatically; call this for other cues. No-op on the server,
 * before the runtime boots, and for URLs that are not on this origin.
 */
export function prefetch(href: string): void {
    runtime?.prefetch(href);
}

/**
 * Forget prefetched pages (all, or the one for `href`), so the next navigation asks the server.
 * Call it after a change those pages may show: a save, a delete, signing in or out.
 */
export function clearPrefetch(href?: string): void {
    runtime?.clearPrefetch(href);
}

/**
 * Ask the server for the current page's props again and render with them. The page keeps its state
 * and scroll position. Rejects when the server cannot be reached or fails, and the page then stays as
 * it is. This works for `clientNavigation: false` pages too. When the server no longer answers with a page (a sign-in redirect, a new deploy), the document is loaded.
 */
export function reload(): Promise<void> {
    return runtime ? runtime.reload() : Promise.resolve();
}

export interface SetUrlOptions {
    /** Change the current history entry instead of adding one. */
    replace?: boolean;
    /** `useLocation().state` of the entry. */
    state?: unknown;
}

/**
 * Change the URL without asking the server, for state the page keeps in it: a filter, a tab, an open
 * folder. The page stays, `useLocation()` reports the new URL, and Back and Forward between
 * such URLs ask nothing either. Use it instead of `history.pushState`.
 */
export function setUrl(to: string, options?: SetUrlOptions): void {
    runtime?.setUrl(to, options);
}

/* ---------------------------------- leaving a page with unsaved work --------------------------------- */

interface LeaveGuard {
    ask(leave: () => void): void;
}
const guards = new Set<LeaveGuard>();
let unloadAllowed = false;

/** @internal A page is guarding against being left. */
export function __isGuarded(): boolean {
    return guards.size > 0;
}

/** @internal Ask every guard in turn; `leave` runs once all have agreed. */
export function __askToLeave(leave: () => void): void {
    const list = [...guards];
    const step = (i: number): void => {
        if (i >= list.length) {
            leave();
            return;
        }
        if (!guards.has(list[i])) {
            step(i + 1);
            return;
        }
        let answered = false;
        list[i].ask(() => {
            if (answered) return;
            answered = true;
            step(i + 1);
        });
    };
    step(0);
}

/** @internal The visitor has agreed to leave: the document load that follows must not ask again. */
export function __allowUnload(): void {
    unloadAllowed = true;
    // The load may turn out to be a download that leaves the page where it is.
    setTimeout(() => {
        unloadAllowed = false;
    }, 1000);
}

const DEFAULT_QUESTION = 'You have unsaved changes. Leave this page?';

/**
 * While `active`, ask before the page is left: by a link, `navigate()`, Back or Forward, and (with
 * the browser's own question) by closing the tab or loading another document.
 *
 *   const release = useLeaveGuard(dirty, 'Discard the draft?');
 *
 * `ask` is the question for a confirm dialog, or a function that shows your own dialog and calls
 * `leave()` when the visitor agrees. The returned function lifts the guard at once, for leaving on
 * purpose before React has rendered again: `await save(); release(); navigate('/posts')`.
 * `setUrl()` and `#fragment` links keep the page, so they never ask.
 */
export function useLeaveGuard(active: boolean, ask: string | ((leave: () => void) => void) = DEFAULT_QUESTION): () => void {
    const latest = React.useRef(ask);
    const mine = React.useRef<LeaveGuard | null>(null);
    React.useEffect(() => {
        latest.current = ask;
    });
    React.useEffect(() => {
        if (!active) return undefined;
        const guard: LeaveGuard = {
            ask: (leave) => {
                const how = latest.current;
                if (typeof how === 'function') how(leave);
                else if (window.confirm(how)) leave();
            },
        };
        const onBeforeUnload = (e: BeforeUnloadEvent): void => {
            if (unloadAllowed || !guards.has(guard)) return;
            e.preventDefault();
            e.returnValue = ''; // Chromium before 119
        };
        guards.add(guard);
        mine.current = guard;
        window.addEventListener('beforeunload', onBeforeUnload);
        return () => {
            guards.delete(guard);
            window.removeEventListener('beforeunload', onBeforeUnload);
        };
    }, [active]);
    return React.useCallback(() => {
        if (mine.current) guards.delete(mine.current);
    }, []);
}

/* ---------------------------------------- public environment ---------------------------------------- */

let publicValues: Record<string, string> = {};

/** @internal Set by the runtime and by the server renderer before any page code runs. */
export function __setPublicEnv(values: Record<string, string>): void {
    publicValues = values;
}

/**
 * Value of an environment variable listed in `react({ publicEnv: [...] })`, the same on the server
 * and in the browser. `undefined` when it is not set or not listed.
 */
export function publicEnv(name: string): string | undefined {
    return Object.prototype.hasOwnProperty.call(publicValues, name) ? publicValues[name] : undefined;
}
