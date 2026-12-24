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

interface PrefetchImpl {
    prefetch(href: string): void;
    clear(href?: string): void;
}
let prefetchImpl: PrefetchImpl | null = null;

/** @internal Registered by the runtime once it boots. */
export function __setPrefetch(impl: PrefetchImpl | null): void {
    prefetchImpl = impl;
}

/**
 * Warm up a same-origin `GET_REACT` page (its data and code) so navigating there is instant.
 * Links are prefetched on hover automatically; call this for other cues. No-op on the server,
 * before the runtime boots, and for URLs that are not on this origin.
 */
export function prefetch(href: string): void {
    prefetchImpl?.prefetch(href);
}

/**
 * Forget prefetched pages (all, or the one for `href`), so the next navigation asks the server.
 * Call it after a change those pages may show: a save, a delete, signing in or out.
 */
export function clearPrefetch(href?: string): void {
    prefetchImpl?.clear(href);
}
