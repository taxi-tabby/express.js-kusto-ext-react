/**
 * Constants shared by the Node side (extension, shell, bundler) and the browser runtime.
 * This module must stay dependency-free: it is bundled into the client.
 */

/**
 * Request header the client runtime sends when it fetches the next page during a client-side
 * navigation. A `GET_REACT` route answers such a request with a {@link NavPayload} as JSON
 * instead of the HTML shell.
 */
export const NAV_HEADER = 'X-Kusto-React-Nav';

/**
 * Request header naming the page a navigation starts from: `<page key> <path>`, both
 * percent-encoded. The path has no query, which may hold tokens. It comes from the browser, so it is a hint and never proof of anything.
 */
export const FROM_HEADER = 'X-Kusto-React-From';

/**
 * Request header of `reload()`, next to {@link NAV_HEADER}: fresh props for the page already on screen.
 * `clientNavigation` does not apply, since nothing is navigated.
 */
export const RELOAD_HEADER = 'X-Kusto-React-Reload';

/** Status that tells the runtime "load this URL as a document" (see `clientNavigation`). */
export const DOCUMENT_ONLY_STATUS = 409;

/** `id` of the `<script type="application/json">` element that carries the boot data. */
export const DATA_ELEMENT_ID = '__KUSTO_DATA__';

/** Module specifier user pages import the navigation hooks from. */
export const CLIENT_MODULE = '@expressjs-kusto/react/client';

/** Client-side navigation settings, sent to the browser in the boot data. */
export interface NavigationSettings {
    /** Prefetch a `GET_REACT` page when a link to it is hovered, focused or touched. */
    prefetch: boolean;
    /** How long (ms) a prefetched page stays usable for a navigation. */
    prefetchTtl: number;
    /** Also navigate client-side for plain same-origin `<a href>` clicks (not just `<Link>`). */
    anchors: boolean;
}

/** Data the shell hands to the client runtime (serialized into {@link DATA_ELEMENT_ID}). */
export interface BootData {
    /** Page key to mount. */
    page: string;
    /** Props for the page component. */
    props: Record<string, unknown>;
    /** `#root` holds server-rendered markup to hydrate. */
    ssr: boolean;
    /** Build id of the assets this document loaded; a navigation answered by another build reloads. */
    build: string;
    navigation: NavigationSettings;
    /**
     * URL patterns of the `GET_REACT` routes. Prefetch and plain-anchor interception only touch
     * matching URLs, so arbitrary links (`/logout`, downloads) are never requested in advance.
     */
    routes?: string[];
    /** URL patterns of the routes that must never be prefetched (`GET_REACT(..., { prefetch: false })`). */
    noPrefetch?: string[];
    /** Stylesheets the page imports (enabled while it is shown). */
    css?: string[];
    /** Values of the variables listed in `react({ publicEnv })`. */
    env?: Record<string, string>;
    /**
     * This page is always loaded as a document (`clientNavigation: false`): its props are not copied
     * into `history.state`, where a one-time token would outlive the page.
     */
    ephemeral?: boolean;
    /** Dev only: URL of the live-reload event stream. */
    dev?: { events: string };
}

/** JSON body a `GET_REACT` route returns for a client-side navigation request. */
export interface NavPayload {
    __kusto: 1;
    build: string;
    page: string;
    props: Record<string, unknown>;
    title: string;
    /** Stylesheets the page imports; the runtime loads them before showing the page. */
    css?: string[];
}
