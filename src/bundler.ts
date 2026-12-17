import * as fs from 'fs';
import * as path from 'path';
import type { DiscoveredPage } from './types';

const PAGE_EXTENSIONS = ['.tsx', '.jsx', '.ts', '.js'];

/** Recursively discover page component files under `pagesDir` (filename order, nested keys joined by `/`). */
export function discoverPages(pagesDir: string): DiscoveredPage[] {
    if (!fs.existsSync(pagesDir)) return [];
    const out: DiscoveredPage[] = [];

    const walk = (dir: string, prefix: string): void => {
        const entries = fs
            .readdirSync(dir, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full, prefix ? `${prefix}/${entry.name}` : entry.name);
                continue;
            }
            if (entry.name.endsWith('.d.ts')) continue;
            const ext = path.extname(entry.name);
            if (!PAGE_EXTENSIONS.includes(ext)) continue;
            const base = entry.name.slice(0, -ext.length);
            if (base.endsWith('.test') || base.endsWith('.spec')) continue;
            const key = prefix ? `${prefix}/${base}` : base;
            out.push({ key, importPath: `./${key}` });
        }
    };

    walk(pagesDir, '');
    return out;
}

/**
 * Generate the shared prelude both entries embed: namespace-import every page and build
 * `__KUSTO_REGISTRY` (page key -> default-exported component). Kept in one place so the client
 * and server registries can never drift.
 *
 * - Namespace imports (`import * as P0`, not `import P0 from`): a module co-located under the
 *   pages dir with only named exports (a shared helper) must not break the whole bundle. A
 *   namespace import always resolves and `P.default` is undefined when there is no default
 *   export, whereas a default import makes esbuild hard-fail the ENTIRE build for such a module.
 * - A page is a module with a default export (its component); named-export-only modules are
 *   helpers and are skipped (and named once in dev) rather than registered.
 * - Null-prototype maps: page keys come from filenames, so a file named `__proto__` or
 *   `constructor` must not collide with `Object.prototype` (a `{}` literal would treat
 *   `"__proto__": P` as a prototype setter, and `{}[name]` could inherit a truthy member).
 */
export function generateRegistrySource(pages: DiscoveredPage[]): string {
    const imports = pages.map((p, i) => `import * as P${i} from ${JSON.stringify(p.importPath)};`).join('\n');
    const assigns = pages.map((p, i) => `__KUSTO_MODULES[${JSON.stringify(p.key)}] = P${i};`).join('\n');
    return `${imports}

var __KUSTO_MODULES = Object.create(null);
${assigns}
var __KUSTO_REGISTRY = Object.create(null);
var __KUSTO_SKIPPED = [];
for (var __key in __KUSTO_MODULES) {
  var __mod = __KUSTO_MODULES[__key];
  if (__mod && __mod.default) __KUSTO_REGISTRY[__key] = __mod.default;
  else __KUSTO_SKIPPED.push(__key);
}
if (__KUSTO_SKIPPED.length && process.env.NODE_ENV !== 'production') {
  console.warn('[kusto-react] Ignored ' + __KUSTO_SKIPPED.length + ' module(s) under the pages dir with no default export (treated as helpers, not pages): ' + __KUSTO_SKIPPED.join(', ') + '. If one should be a page, add a default export.');
}`;
}

/**
 * Request header the client runtime sends when it fetches the next page during a client-side
 * navigation. A `GET_REACT` route answers such a request with the page payload as JSON
 * (`{ __kusto: 1, page, props, title }`) instead of the HTML shell.
 */
export const NAV_HEADER = 'X-Kusto-React-Nav';

/**
 * Generate the client entry source that imports every page and mounts the one named by `window.__KUSTO_PAGE__`.
 *
 * Client-side navigation: pages render inside `__KustoRouter`, a `react-router` `<Router>` whose
 * navigator loads the next page BEFORE committing the URL. On `<Link>` / `useNavigate` it fetches
 * the target with {@link NAV_HEADER}; a `GET_REACT` route replies `{ page, props, title }`, and the
 * new page (already in the bundle) is swapped in and the URL pushed, with no document reload.
 *
 * - Not a `GET_REACT` page (plain Express route, error, redirect, network failure, unknown page):
 *   a normal browser navigation to that URL. The URL is only pushed on success, so the fallback
 *   never leaves a pushed history entry behind (re-loading a pushed entry ties the document's
 *   other pushed entries to the new document, which then can't handle Back).
 * - 404: the server has no page there, so it can only be a client-only route rendered by the
 *   current page's own `<Routes>`; the URL changes and the current page stays (prior behavior).
 * - Back/forward (`popstate`) loads the page for the new URL the same way.
 */
export function generateEntrySource(pages: DiscoveredPage[]): string {
    return `import React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { Router, createPath } from 'react-router-dom';
${generateRegistrySource(pages)}

var __KUSTO_NAV_HEADER = ${JSON.stringify(NAV_HEADER)};

function __kustoKey() {
  return Math.random().toString(36).slice(2, 10);
}

function __kustoWindowLocation() {
  var st = window.history.state;
  return {
    pathname: window.location.pathname,
    search: window.location.search,
    hash: window.location.hash,
    state: st && st.usr !== undefined ? st.usr : null,
    key: (st && st.key) || 'default',
  };
}

/**
 * Ask the server what lives at \`url\` (path + search). Resolves to
 * { kind: 'page', data } | { kind: 'keep' } (404: client-only route) | { kind: 'hard', url }.
 */
function __kustoLoad(url) {
  var headers = { Accept: 'application/json' };
  headers[__KUSTO_NAV_HEADER] = '1';
  return fetch(url, { headers: headers, credentials: 'same-origin' })
    .then(function (res) {
      // A redirect (e.g. auth -> /login) changes the real URL: let the browser load it properly.
      if (res.redirected) return { kind: 'hard', url: res.url };
      if (res.status === 404) return { kind: 'keep' };
      var type = res.headers.get('content-type') || '';
      if (!res.ok || type.indexOf('application/json') === -1) return { kind: 'hard', url: url };
      return res.json().then(function (data) {
        if (!data || data.__kusto !== 1 || !__KUSTO_REGISTRY[data.page]) return { kind: 'hard', url: url };
        return { kind: 'page', data: data };
      });
    })
    .catch(function () {
      return { kind: 'hard', url: url };
    });
}

function __KustoRouter(initial) {
  var _s = React.useState(function () {
    return { page: initial.page, props: initial.props, location: __kustoWindowLocation(), action: 'POP', scroll: null };
  });
  var state = _s[0];
  var setState = _s[1];
  var current = React.useRef(state);
  current.current = state;
  // Only the latest navigation may commit; an older in-flight load is dropped when it resolves.
  var navSeq = React.useRef(0);

  var navigator = React.useMemo(function () {
    function navigate(to, usr, replace) {
      var href = typeof to === 'string' ? to : createPath(to);
      var u = new URL(href, window.location.href);
      // Never leave the site from the router: navigate('//evil.example') built
      // from user input (e.g. ?next=) must not become an open redirect. External links belong
      // in a plain <a href> (a <Link> to an absolute URL already renders one).
      if (u.origin !== window.location.origin) {
        console.error('[kusto-react] Refused client-side navigation to another origin: ' + u.origin + '. Use <a href> for external links.');
        return;
      }
      var seq = ++navSeq.current;
      var loc = { pathname: u.pathname, search: u.search, hash: u.hash, state: usr === undefined ? null : usr, key: __kustoKey() };
      var action = replace ? 'REPLACE' : 'PUSH';
      var commit = function (next) {
        var prev = current.current;
        var page = next ? next.page : prev.page;
        var props = next ? (next.props || {}) : prev.props;
        if (next && typeof next.title === 'string') document.title = next.title;
        // Remember which page this entry shows, so Back onto a client-only route restores it.
        var entry = { usr: loc.state, key: loc.key, idx: 0, kusto: { page: page, props: props, title: document.title } };
        var url = loc.pathname + loc.search + loc.hash;
        if (replace) window.history.replaceState(entry, '', url); else window.history.pushState(entry, '', url);
        setState({
          page: page,
          props: props,
          location: loc,
          action: action,
          scroll: next ? { hash: loc.hash } : (loc.hash ? { hash: loc.hash, keep: true } : null),
        });
      };
      var shown = current.current.location;
      // Same document URL (hash-only change): nothing to load.
      if (loc.pathname === shown.pathname && loc.search === shown.search) {
        commit(null);
        return;
      }
      __kustoLoad(loc.pathname + loc.search).then(function (r) {
        if (seq !== navSeq.current) return;
        if (r.kind === 'page') commit(r.data);
        else if (r.kind === 'keep') commit(null);
        else if (replace) window.location.replace(r.url === loc.pathname + loc.search ? r.url + loc.hash : r.url);
        else window.location.assign(r.url === loc.pathname + loc.search ? r.url + loc.hash : r.url);
      });
    }
    return {
      createHref: function (to) {
        return typeof to === 'string' ? to : createPath(to);
      },
      encodeLocation: function (to) {
        var u = new URL(typeof to === 'string' ? to : createPath(to), window.location.origin);
        return { pathname: u.pathname, search: u.search, hash: u.hash };
      },
      go: function (delta) {
        window.history.go(delta);
      },
      push: function (to, usr) {
        navigate(to, usr, false);
      },
      replace: function (to, usr) {
        navigate(to, usr, true);
      },
    };
  }, []);

  // Back/forward: the URL has already changed, so load what lives there and swap it in.
  React.useEffect(function () {
    // Record the initially rendered page on the document's own entry (see commit).
    var st = window.history.state;
    var init = current.current;
    window.history.replaceState(
      Object.assign({}, st && typeof st === 'object' ? st : {}, { kusto: { page: init.page, props: init.props, title: document.title } }),
      ''
    );
    var onPop = function () {
      var seq = ++navSeq.current;
      var loc = __kustoWindowLocation();
      var shown = current.current.location;
      // Not a server page here (client-only route): show the page this entry was showing.
      var keep = function () {
        var saved = window.history.state && window.history.state.kusto;
        var prev = current.current;
        var known = saved && __KUSTO_REGISTRY[saved.page];
        if (known && typeof saved.title === 'string') document.title = saved.title;
        setState({
          page: known ? saved.page : prev.page,
          props: known ? (saved.props || {}) : prev.props,
          location: loc,
          action: 'POP',
          scroll: null,
        });
      };
      if (loc.pathname === shown.pathname && loc.search === shown.search) {
        keep();
        return;
      }
      __kustoLoad(loc.pathname + loc.search).then(function (r) {
        if (seq !== navSeq.current) return;
        if (r.kind === 'page') {
          if (typeof r.data.title === 'string') document.title = r.data.title;
          setState({ page: r.data.page, props: r.data.props || {}, location: loc, action: 'POP', scroll: null });
        } else if (r.kind === 'keep') {
          keep();
        } else {
          window.location.reload();
        }
      });
    };
    window.addEventListener('popstate', onPop);
    return function () {
      window.removeEventListener('popstate', onPop);
    };
  }, []);

  // After a pushed/replaced navigation commits: jump to the #hash target, else to the top of the
  // new page. Back/forward leaves scrolling to the browser.
  React.useLayoutEffect(function () {
    var s = state.scroll;
    if (!s) return;
    if (s.hash) {
      var id = s.hash.slice(1);
      try { id = decodeURIComponent(id); } catch (e) {}
      var target = document.getElementById(id);
      if (target) { target.scrollIntoView(); return; }
    }
    if (!s.keep) window.scrollTo(0, 0);
  }, [state]);

  var Page = __KUSTO_REGISTRY[state.page];
  // key: a different page remounts; the same page under a new URL just receives new props.
  return React.createElement(
    Router,
    { location: state.location, navigationType: state.action, navigator: navigator },
    React.createElement(Page, Object.assign({}, state.props, { key: state.page }))
  );
}

function __kustoMount() {
  var w = window;
  var name = w.__KUSTO_PAGE__;
  var props = w.__KUSTO_PROPS__ || {};
  var el = document.getElementById('root');
  if (!el) return;
  var Page = name ? __KUSTO_REGISTRY[name] : undefined;
  if (!Page) {
    el.textContent = 'Kusto React: page "' + name + '" was not found in the client bundle.';
    return;
  }
  // __KustoRouter renders no DOM of its own, so SSR markup (StaticRouter > Page) still hydrates cleanly.
  var element = React.createElement(__KustoRouter, { page: name, props: props });
  if (w.__KUSTO_SSR__) {
    hydrateRoot(el, element);
  } else {
    createRoot(el).render(element);
  }
}

__kustoMount();
`;
}

export interface BuildClientOptions {
    /** Absolute path to the pages directory. */
    pagesDir: string;
    /** Absolute path of the bundle to write. */
    outFile: string;
    /** Production mode (minify, no sourcemap). */
    production: boolean;
}

export interface BuildClientResult {
    pages: DiscoveredPage[];
    outFile: string;
}

/** Bundle all discovered pages + the client runtime into a single browser IIFE via esbuild. */
export async function buildClientBundle(opts: BuildClientOptions): Promise<BuildClientResult> {
    const pages = discoverPages(opts.pagesDir);
    const entrySource = generateEntrySource(pages);
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    await esbuild.build({
        stdin: {
            contents: entrySource,
            resolveDir: opts.pagesDir,
            sourcefile: '__kusto_react_entry.tsx',
            loader: 'tsx',
        },
        bundle: true,
        outfile: opts.outFile,
        platform: 'browser',
        format: 'iife',
        jsx: 'automatic',
        minify: opts.production,
        sourcemap: !opts.production,
        logLevel: 'silent',
        define: { 'process.env.NODE_ENV': JSON.stringify(opts.production ? 'production' : 'development') },
    });

    return { pages, outFile: opts.outFile };
}
