/** HTML shell generation for a React page. */
import { DATA_ELEMENT_ID } from './constants';
import type { BootData, NavigationSettings } from './constants';
import { escapeHtml, jsonForScript } from './escape';
import { hasMeta, renderAttrs, renderTags } from './document';
import type { DocumentParts } from './document';

/** Navigation settings used when the caller passes none. */
export const DEFAULT_NAVIGATION: NavigationSettings = { prefetch: true, prefetchTtl: 5_000, anchors: false };

export interface ShellParams {
    /** Page key (e.g. `Home`) the client runtime should mount. */
    page: string;
    /** Static props passed to the page component. */
    props?: Record<string, unknown>;
    /**
     * URL of the client entry module (e.g. `/__kusto_react/client-AB12CD34.js`). Omitted when there
     * is no client build: the shell then has no script (SSR markup still shows).
     */
    clientSrc?: string;
    /** Stylesheet URL(s) for every page. Each becomes a `<link rel="stylesheet">`, before `head`. */
    cssSrc?: string | string[];
    /**
     * Stylesheets only this page imports. Linked like `cssSrc` but marked, so the runtime can
     * switch them off when another page is shown.
     */
    pageCss?: string[];
    /** URL patterns of all `GET_REACT` routes (prefetch / anchor interception targets). */
    routes?: string[];
    /** URL patterns of the routes that must never be prefetched. */
    noPrefetch?: string[];
    /** Module URLs to `<link rel="modulepreload">` (the page's chunks), so they load in parallel. */
    preload?: string[];
    /** Document `<title>`. */
    title: string;
    /** `<html lang>`. Default: `en`. */
    lang?: string;
    /** Extra HTML injected into `<head>` as is (trusted). */
    head?: string;
    /** Structured additions, escaped here. `htmlAttrs.lang` overrides `lang`. */
    parts?: DocumentParts;
    /**
     * Pre-rendered page markup (from server-side `renderToString`). When set, it is
     * injected verbatim into `#root` and the client runtime hydrates instead of
     * doing a fresh client render. When absent, `#root` is empty (CSR).
     */
    ssrHtml?: string;
    /** CSP nonce for the module script / preloads (`script-src 'nonce-…'`). */
    nonce?: string;
    /** Build id of the linked assets (see `ClientManifest.build`). */
    build?: string;
    /** Client-side navigation settings. */
    navigation?: NavigationSettings;
    /** Values `publicEnv()` returns in the browser. */
    env?: Record<string, string>;
    /** Keep the props out of `history.state` (see `BootData.ephemeral`). */
    ephemeral?: boolean;
    /** Dev only: live-reload event stream URL. */
    devEvents?: string;
}

export { escapeHtml, jsonForScript } from './escape';

/**
 * Reduce props to the exact value the client will hydrate from. The client reads the boot data,
 * which is `JSON.stringify(props)` (see {@link renderShell}), so for SSR the server must render
 * from the same JSON-round-tripped value. Otherwise values that don't survive a JSON round-trip
 * (Date, `undefined`, NaN/Infinity, Map/Set, functions) diverge between server render and client
 * hydration, causing hydration mismatches. Non-serializable input (e.g. BigInt) is returned
 * unchanged so the shell's own serialization surfaces the same error it always has.
 */
export function toSerializableProps(props: Record<string, unknown>): Record<string, unknown> {
    try {
        return JSON.parse(JSON.stringify(props ?? {}));
    } catch {
        return props ?? {};
    }
}

/**
 * Render the HTML shell that boots a React page.
 *
 * CSP-friendly: nothing executes inline. Boot data is a non-executable
 * `<script type="application/json">` block and the runtime is an external module script, so the
 * page works under `script-src 'self'`; with a nonce-based policy pass `nonce`.
 */
export function renderShell(params: ShellParams): string {
    const nonceAttr = params.nonce ? ` nonce="${escapeHtml(params.nonce)}"` : '';
    const styles = (Array.isArray(params.cssSrc) ? params.cssSrc : params.cssSrc ? [params.cssSrc] : [])
        .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}" />\n`)
        .join('');
    const pageStyles = (params.pageCss ?? [])
        .map((href) => `<link rel="stylesheet" href="${escapeHtml(href)}" data-kusto-page-css />\n`)
        .join('');
    const preloads = (params.preload ?? [])
        .map((href) => `<link rel="modulepreload" href="${escapeHtml(href)}"${nonceAttr} />\n`)
        .join('');
    const data: BootData = {
        page: params.page,
        props: params.props ?? {},
        ssr: !!params.ssrHtml,
        build: params.build ?? '',
        navigation: params.navigation ?? DEFAULT_NAVIGATION,
        ...(params.routes ? { routes: params.routes } : {}),
        ...(params.noPrefetch && params.noPrefetch.length ? { noPrefetch: params.noPrefetch } : {}),
        ...(params.pageCss && params.pageCss.length ? { css: params.pageCss } : {}),
        ...(params.env && Object.keys(params.env).length ? { env: params.env } : {}),
        ...(params.ephemeral ? { ephemeral: true } : {}),
        ...(params.devEvents ? { dev: { events: params.devEvents } } : {}),
    };
    // ssrHtml is already valid HTML produced by renderToString — inject it verbatim
    // (escaping it would corrupt the markup and break hydration).
    const rootContent = params.ssrHtml ?? '';
    const script = params.clientSrc
        ? `<script type="module" src="${escapeHtml(params.clientSrc)}"${nonceAttr}></script>\n`
        : '';
    const parts = params.parts ?? {};
    const htmlAttrs = renderAttrs({ lang: params.lang ?? 'en', ...parts.htmlAttrs }, 'html');
    const headTags = parts.head ?? [];
    const viewport = hasMeta(headTags, 'viewport') ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1" />\n';
    return `<!DOCTYPE html>
<html${htmlAttrs}>
<head>
<meta charset="utf-8" />
${viewport}<title>${escapeHtml(params.title)}</title>
${styles}${pageStyles}${preloads}${params.head ?? ''}
${renderTags(headTags, params.nonce)}</head>
<body${renderAttrs(parts.bodyAttrs, 'body')}>
<div id="root">${rootContent}</div>
${renderTags(parts.bodyEnd ?? [], params.nonce)}<script id="${DATA_ELEMENT_ID}" type="application/json">${jsonForScript(data)}</script>
${script}</body>
</html>`;
}
