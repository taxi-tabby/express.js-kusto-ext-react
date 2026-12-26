# @expressjs-kusto/react

React rendering extension for the [Express.js-Kusto](https://github.com/) framework. Adds a
`router.GET_REACT('Page')` method that renders React pages, wired through the framework's
**Convention-over-Configuration extension system** — no changes to framework core.

> **CSR by default, SSR optional.** By default `GET_REACT` serves an HTML shell that boots the
> named React page in the browser (CSR), inside a `react-router` router. `<Link>`s between
> `GET_REACT` pages navigate client-side, with no page reload. Enable
> **server-side rendering with hydration** per route or globally with the `ssr` option — see
> [Server-side rendering](#server-side-rendering-optional).

## How it fits

This is a **Kusto extension**: it ships a plain `KustoExtension` object and is activated by a
one-line file under your project's `src/app/extensions/` folder. When loaded, the framework
registers `GET_REACT` on `ExpressRouter`, serves the built client assets, and (in dev) rebuilds
the bundle on boot. The new method appears in your IDE via a TypeScript declaration-merge.

## Requirements

- A project built on the Express.js-Kusto framework (with the extension system, i.e. the
  `src/app/extensions/` convention and `@lib` path alias).
- Peer dependencies installed in that project: `react`, `react-dom`, `react-router-dom`, `express`.

## Install

```bash
npm install @expressjs-kusto/react
```

`react`, `react-dom`, and `react-router-dom` are peer dependencies and are
installed automatically by npm 7+ (and modern pnpm/yarn). If your package
manager does not auto-install peers, add them explicitly:

```bash
npm install @expressjs-kusto/react react react-dom react-router-dom
```

## Setup

### 1. Activate the extension (CoC)

Create `src/app/extensions/react.ts`:

```typescript
import { react } from '@expressjs-kusto/react';
import type { ReactRouteOptions } from '@expressjs-kusto/react';

declare module '@lib/http/routing/expressRouter' {
    interface ExpressRouter {
        GET_REACT(component: string, options?: ReactRouteOptions): this;
    }
}

export default react({});
```

The `declare module` block augments `ExpressRouter` so `router.GET_REACT(...)` is
recognised across your project (IntelliSense + type-checking). Declaring it in the
activation file is the reliable approach — it merges into your host's `@lib`
`ExpressRouter` regardless of how `types`/`typeRoots` are configured in `tsconfig`.

### 2. Add React pages

Put page components under `src/app/views/` (configurable). Each file default-exports a component:

```tsx
// src/app/views/Home.tsx
export default function Home(props: { name?: string }) {
  return <h1>Hello {props.name ?? 'world'}</h1>;
}
```

Nested files become slash-separated keys: `src/app/views/admin/Dashboard.tsx` → `admin/Dashboard`.

### 3. Render pages from routes

In any `route.ts`, the Express route maps to a React page — the framework owns the routing:

```typescript
import { ExpressRouter } from '@lib/http/routing/expressRouter';

const router = new ExpressRouter();
router.GET_REACT('Home', { props: { name: 'kusto' }, title: 'Home' });
export default router.build();
```

`GET_REACT` is chainable like the other verbs and auto-registers an OpenAPI entry.

### 4. Styling with Tailwind CSS

Tailwind CSS **v4** is bundled and enabled by default — just use utility classes
in your page components:

```tsx
// src/app/views/Home.tsx
export default function Home() {
  return <h1 className="text-3xl font-bold text-indigo-600">Hello</h1>;
}
```

The extension compiles a stylesheet (scanning your components) and injects a
`<link>` into every page shell automatically. No `tailwind.config.js` is needed.

To customize (add `@theme`, custom CSS, extra `@source` paths), create
`src/app/views/app.css` — it becomes the Tailwind input:

```css
@import "tailwindcss";

@theme {
  --color-brand: #5b21b6;
}
```

Disable Tailwind with `react({ tailwind: false })`, or point at a different input
with `react({ cssEntry: 'styles/app.css' })`.

### 5. Server-side rendering (optional)

CSR is the default. To server-render a page's HTML and **hydrate** it on the client,
opt in per route or globally:

```typescript
// Per route (CSR stays the default for every other route):
router.GET_REACT('Home', { ssr: true, props: { name: 'kusto' } });

// Or flip the default for all pages, overriding per route as needed:
export default react({ ssr: true });        // global default
router.GET_REACT('Landing');                 // SSR (inherits the default)
router.GET_REACT('Dashboard', { ssr: false }); // opt this one back to CSR
```

When `ssr` is on, the extension builds a Node-side **server bundle** and renders the page
with `renderToString` inside a `react-router` `StaticRouter`; the same props feed both the
server render and client hydration (`hydrateRoot`). The client bundle still loads so the
page is interactive after hydration.

**Notes**

- **SSR-safe components.** Page components rendered with `ssr: true` must not touch
  browser-only globals (`window`, `document`, `localStorage`) during render. Move such
  access into effects (`useEffect`), which run only on the client.
- **Graceful fallback.** If a page can't be server-rendered (it throws while it loads or
  renders), the extension logs a warning and serves the CSR shell for that page. Pages load on
  their first render, so one that touches `window` at import time never affects the others.
- **No new dependencies.** SSR uses `react-dom/server` and react-router's `StaticRouter`, which
  are already part of the required peer dependencies.

#### Streaming slow data

`ssr: 'stream'` sends a page before its slow data is there. Leave the slow part of `props` as a
**promise**. The visitor sees the page at once, with a fallback in that place, and can already use it.
The data and the HTML made from it follow in the same response:

```typescript
router.GET_REACT('Product', {
    path: '/:id',
    ssr: 'stream',
    props: async (req, res, injected, repo) => ({
        product: await repo.getRepository('product').find(req.params.id), // the page waits for this
        reviews: repo.getRepository('review').ofProduct(req.params.id), // but not for this
    }),
});
```

```tsx
import { Suspense } from 'react';
import { Await } from 'react-router-dom';

export default function ProductPage({ product, reviews }: { product: Product; reviews: Promise<Review[]> }) {
    return (
        <>
            <h1>{product.name}</h1>
            <Suspense fallback={<p>Loading the reviews…</p>}>
                <Await resolve={reviews} errorElement={<p>The reviews are not available.</p>}>
                    {(list: Review[]) => list.map((review) => <p key={review.id}>{review.text}</p>)}
                </Await>
            </Suspense>
        </>
    );
}
```

Streaming needs React 18.2 or later, and `<Await>` needs `react-router-dom` 6.4 or later. With React 19,
`use(reviews)` in a component inside the `<Suspense>` works too.

- **Give every `<Await>` an `errorElement`.** It is shown when the promise fails. Without one, the
  whole page fails. The browser does not get the reason, but `onError` does.
- **Time limit.** A promise that takes longer than `streamTimeout` (10 seconds) counts as failed. If
  the connection breaks off, the page shows its `errorElement`s too, at the latest `streamTimeout` + 5
  seconds after the last piece.
- **Create the promise last**, in the `return` as above. One that fails while `props` still waits for
  something else is an unhandled rejection, unless it has a handler: `reviews.catch(() => {})`.
- **What goes out first** cannot depend on a promise: the status, redirects, headers, `title` and `document`.
- **Only promises directly among the `props`** are waited for, not those inside another value. In the
  other modes, and when a link leads to the page, it is shown once all of them are there.
- **Crawlers** (search engines, link previews) get the whole page at once. They are known by their
  `User-Agent`. A browser without JavaScript keeps showing the fallbacks.
- **Browsers.** `DOMContentLoaded` and `load` fire after the last piece. WebKit (Safari) shows a page that is
  still arriving only once it holds a few hundred characters of text.
- **Proxies** must pass the pieces on as they come. nginx is asked to by the header `X-Accel-Buffering: no`.
  The `compression` middleware works.

### 6. Client-side navigation

Use `react-router`'s `<Link>` and `useNavigate()` between `GET_REACT` pages: the next page
loads **without a document reload**, like a single-page app, while every page keeps its own
Express route and `props`.

```tsx
import { Link } from 'react-router-dom';
import { useKustoNavigation, prefetch } from '@expressjs-kusto/react/client';

export default function Layout({ children }: { children: React.ReactNode }) {
    const nav = useKustoNavigation(); // { state: 'idle' | 'loading', location }
    return (
        <>
            {nav.state === 'loading' && <div className="fixed top-0 h-1 w-full animate-pulse bg-blue-500" />}
            <Link to="/users/42">Profile</Link>
            <button onMouseEnter={() => prefetch('/reports')}>Reports</button>
            {children}
        </>
    );
}
```

- **Prefetch.** Hovering (65 ms), focusing or touching a link loads that page's data and code
  in the background, so the click feels instant. Opt a link out with
  `data-kusto-prefetch="false"`. Prefetch is skipped when the browser asks to save data. Only
  links whose URL matches a `GET_REACT` route are prefetched, so a hovered `/logout` or a
  download link is never requested in advance.
- **Fallbacks.** A target that isn't a `GET_REACT` page (a plain Express route, a redirect, an
  error, a new deploy) gets a normal full-page load. So does an error status without
  a page, and a page that throws while rendering. A page sent with an error status is shown like any other. A `404` for a URL that no `GET_REACT` route owns keeps the current page
  and only changes the URL, so a page's own `<Routes>` keep working.
- **`props` and prefetch.** A prefetch runs the target page's `props`. If that has side effects
  (it consumes a token, marks something as read) or is expensive, use
  `GET_REACT('Verify', { prefetch: false })`. After a change in the browser (a save, a sign-out),
  call `clearPrefetch()` so no page prefetched before it is shown. Plain `<a href>` links are
  prefetched too, but without `navigation.anchors` a click on one loads the document, so `props`
  runs twice: turn `anchors` on, or `prefetch` off, if you mostly use plain links.
- **Scroll and accessibility.** New pages scroll to the top (or to the `#hash`). Back/forward
  restores the scroll position. A screen-reader announcement reads the new title.
- **Plain `<a href>` links** can navigate client-side too, with `navigation: { anchors: true }`.
  Only links to `GET_REACT` routes are taken over. Opt a link out with `data-kusto-reload`,
  `rel="external"`, `target` or `download`. `#fragment` links of the same page and links inside
  an editable element are left to the browser.
- **Page CSS** a page imports applies only while that page is shown (with `splitting`, the
  default). Put CSS every page needs in `views/app.css`. CSS Modules (`*.module.css`) work with SSR.
- **Document-only pages.** `GET_REACT('Editor', { clientNavigation: false })` always loads the
  document, for a page that runs code outside React or whose props hold a one-time token. Such props
  are not copied into `history.state`. `clientNavigation` also takes a function,
  `({ req, from, to }) => boolean`, per route or for all pages. `from` is what the browser reports,
  so use it for convenience, never for access control.
- Navigation never leaves the site: `navigate('//other.example')` is refused (no open
  redirect). Use `<a href>` for external links.

**The URL as page state.** `setUrl('?folder=7')` changes the URL without asking the server. The page
stays, `useLocation()` reports the new URL, and Back and Forward between such URLs ask nothing. Use it
instead of `history.pushState`. A link to the URL the page was loaded from starts the page over.

**Fresh data.** `await reload()` asks the server for the current page's props again. The page keeps
its state and scroll position. It rejects when the server cannot be reached, and the page then stays
as it is. It also works on pages with `clientNavigation: false`.

**Unsaved work.** `useLeaveGuard` asks before the page is left by a link, `navigate()`, Back,
Forward, closing the tab or loading another document:

```tsx
import { useNavigate } from 'react-router-dom';
import { useLeaveGuard } from '@expressjs-kusto/react/client';

const navigate = useNavigate();
const release = useLeaveGuard(dirty, 'Discard the draft?');
// or your own dialog: useLeaveGuard(dirty, (leave) => openDialog({ onConfirm: leave }));

async function onSave() {
    await save();
    release(); // leaving on purpose: do not ask
    navigate('/posts');
}
```

Closing the tab or loading another document always shows the browser's own question, as browsers
allow no other text there.

### 7. App component and layouts

`react({ app: 'views/_app.tsx' })` renders one component around every page. It stays mounted across
client-side navigations, so providers, open connections and a progress bar live there:

```tsx
// src/app/views/_app.tsx
import { useKustoNavigation } from '@expressjs-kusto/react/client';
import type { LayoutProps } from '@expressjs-kusto/react';

export default function App({ children }: LayoutProps) {
    const nav = useKustoNavigation();
    return (
        <ThemeProvider>
            {nav.state === 'loading' && <div className="progress" role="progressbar" />}
            {children}
        </ThemeProvider>
    );
}
```

The build fails if this file has no default export. CSS that both the app component and a page import
is only in the app's sheet, so a page does not undo the app's overrides.

For a part of the site, a page names its layout, or a list with the outermost first. A layout stays
mounted while the next page uses the same one:

```tsx
import AdminLayout from '../../components/AdminLayout';

export default function Users() { /* ... */ }
Users.layout = AdminLayout; // or [SiteLayout, AdminLayout]
```

Both get `{ page, pageProps, children }`. Both are rendered on the server too. Import only the
**type** from `@expressjs-kusto/react` in pages: the package's main entry is server code.

### 8. Routes: services, status, path, title

```typescript
router.GET_REACT('Post', {
    path: '/:id', // below the route file's URL
    props: async (req, res, injected, repo, db) => {
        const post = await repo.getRepository('post').find(req.params.id);
        if (!post) res.status(404); // the page is rendered with this status
        return { post };
    },
    title: (props) => props.post?.title ?? 'Not found',
});
```

`props` gets the arguments of a framework handler. The status set in `props` wins over the `status` option.

Any handler can send a page with `render` of the extension object, e.g. a 404 page after all routes:

```typescript
import reactExt from '../extensions/react'; // the object your activation file exports

app.use((req, res, next) => {
    reactExt.render(req, res, 'NotFound', { status: 404, title: 'Not found' }).catch(next);
});
```

`render` always sends a document. It refuses a client-side navigation, and the browser then loads the
URL as a document. The exception is a `404` for a URL no `GET_REACT` route owns: a `<Link>` there keeps the
current page, whose own `<Routes>` may own the URL. `reactExt.build` is the id of the client build being served, and `isClientNavigation(req)` tells
whether a request comes from the browser runtime.

### 9. Head tags and the HTML document

`document` adds to the HTML document per request, for all pages (`react({ document })`) or for one:

```typescript
router.GET_REACT('Post', {
    props: loadPost,
    document: ({ req, props, title, status }) => ({
        head: [
            { tag: 'meta', attrs: { property: 'og:title', content: title } },
            { tag: 'link', attrs: { rel: 'canonical', href: new URL(req.originalUrl.split('?')[0], 'https://example.com').href } },
            { tag: 'script', attrs: { type: 'application/ld+json' }, json: { '@type': 'Article' } },
        ],
        htmlAttrs: { lang: 'ko', class: 'dark' },
        bodyEnd: [{ tag: 'div', attrs: { id: 'modal-root' } }],
    }),
});
```

- `req.path` is relative to the route file. Use `req.originalUrl` for the page's URL.
- Values are escaped and scripts get the CSP nonce. A tag that would run code from a value (`onclick`,
  `javascript:` URLs, `srcdoc`) is refused with an error.
- A page's tag replaces the same tag of the site (same `name`, `property` or `rel="canonical"`; or
  give both the same `key`).
- `head: [...]` in `react()` sets tags for every page. A **string** is inserted as is: never put user input in it.
- It runs for document loads only. A client-side navigation changes the title and nothing else in `<head>`.

### 10. Errors, environment, build options

```typescript
export default react({
    onError: (error, { phase, page, req }) => monitor.capture(error, { phase, page, url: req.originalUrl }),
    publicEnv: ['MAP_KEY'],
    esbuild: (options) => {
        options.loader['.md'] = 'text';
        options.plugins.push(svgr());
    },
});
```

- **`onError`** hears about a failure in `props`, `title`, `document` and server rendering. The answer stays
  the same (the app's error handler, or CSR for a failed render) unless `onError` throws or answers
  itself. Finish or await the response before returning, or return `true` while it is still being sent:
  `res.status(500).sendFile(file); return true;`. When only a part of a page fails (a promise among the
  `props`, whose name is in `prop`, or something inside a `<Suspense>`), `onError` is called once the page has
  been sent. An answer comes too late then, so check `res.headersSent` first.
- **`publicEnv`** lists variables pages may read with `publicEnv('MAP_KEY')` from
  `@expressjs-kusto/react/client`. They are read when a page is served, so one build fits every environment.
  **Every visitor can see them**: never list a secret.
- **`esbuild`** changes the options of the client and server bundles. File names, format, output and
  splitting are put back afterwards, because serving depends on them.

### 11. Content Security Policy

The shell runs **no inline script**. Boot data is a non-executable
`<script type="application/json">` block, and the runtime is an external module. So a strict
policy works as is:

```
Content-Security-Policy: default-src 'self'; script-src 'self'
```

A page with [streamed data](#streaming-slow-data) is the exception, because React puts the late parts in
place with inline scripts. They carry a nonce, which is added to the `Content-Security-Policy` header of that
response, so the policy above works there too. The app must have set that header by then, as helmet does.
If the policy comes from a proxy or a `<meta>` tag, the browser renders the late parts itself and its
console says why.

With a nonce-based policy, the nonce is put on the module script, its preloads, and the scripts and
styles among your head tags. By default
it is read from `res.locals.cspNonce` (the helmet convention), or pass
`react({ nonce: (req, res) => ... })`.

### 12. Caching and private data

- **Pages** are sent with `Cache-Control: private, no-cache`: only the browser keeps them, and it
  asks again. A `no-store` or `private` value your middleware set is kept, and any value set
  inside `props` wins (`res.set('Cache-Control', ...)`). Navigation JSON is always `private, no-store`.
  Never let a shared cache (a CDN) keep a page with a nonce, such as one with
  [streamed data](#streaming-slow-data): every visitor would get the same nonce.
- **Redirects.** `props` may answer by itself, e.g. `res.redirect('/login')`.
- **Code in pages is public.** Everything a page imports is sent to the browser, for every visitor,
  and so are the page names and the URL patterns of all `GET_REACT` routes. Protect data in the
  route, never by hiding a page. The build warns, with the import chain, when a page pulls in a
  `*.server.ts` file or a file from `src/app/{db,extensions,injectable,repos,routes}`. Make that an
  error with `react({ serverOnly: 'error' })`.

## API

### `react(options?)`

| Option | Default | Description |
|---|---|---|
| `pagesDir` | `views` | Pages directory, relative to `src/app`. |
| `mountPath` | `/__kusto_react` | URL prefix the built client assets are served under. |
| `outDir` | `.kusto/react` | Output dir (relative to project root) for built assets. |
| `serverOutDir` | `<outDir>-server` | Folder for the private server bundle and manifest. Set it when `outDir` is inside `public/`. |
| `title` | `Kusto React` | Default `<title>`. |
| `lang` | `en` | `<html lang>` of the shell. |
| `production` | from `NODE_ENV` | Force production mode (`true`) or dev mode (`false`). See [Building & dev](#building--dev). |
| `tailwind` | `true` | Compile Tailwind CSS (v4) and link it into every page shell. |
| `cssEntry` | `views/app.css` | Tailwind input CSS, relative to `src/app`. Falls back to a default `@import "tailwindcss";` if the file is absent. |
| `head` | – | Extra `<head>` content: a list of tags (escaped), or a trusted HTML string. |
| `document` | – | `(ctx) => { head, bodyEnd, htmlAttrs, bodyAttrs }` per request. See [Head tags](#9-head-tags-and-the-html-document). |
| `app` | – | Component around every page, relative to `src/app`. See [App component](#7-app-component-and-layouts). |
| `clientNavigation` | `true` | `false`, or `({ req, from, to }) => boolean`: whether pages may be shown without a document load. |
| `onError` | – | `(error, { phase, prop, page, route, req, res, build }) => void`. |
| `publicEnv` | – | Names of environment variables pages may read. Visible to every visitor. |
| `esbuild` | – | `(options, { side, production }) => void`: change the esbuild options of both bundles. |
| `ssr` | `false` | Default rendering mode for all pages. `true` server-renders + hydrates; override per route with `GET_REACT(..., { ssr })`. `'stream'` also sends a page before its slow data is there, see [Streaming](#streaming-slow-data). Falls back to CSR if a page can't be server-rendered. |
| `streamTimeout` | `10000` | How long (ms) a promise among the `props` may take. `Infinity`: no limit. |
| `navigation.prefetch` | `true` | Prefetch pages on link hover / focus / touch. |
| `navigation.prefetchTtl` | `5000` | How long (ms) a prefetched page may be used. |
| `navigation.anchors` | `false` | Also navigate client-side for plain same-origin `<a href>` clicks. |
| `splitting` | `true` | One chunk per page, loaded on demand; the current page's chunks are `modulepreload`ed. |
| `nonce` | `res.locals.cspNonce` | `(req, res) => string` CSP nonce for the shell's scripts. |
| `serverOnly` | `warn` | Server code in the browser bundle: `warn`, `error` (fail the build) or `off`. |
| `watch` | `true` | Dev only: rebuild on file changes and live-reload open pages. |

`react()` returns the extension plus `close()`, which stops the dev watcher (useful in tests or
on a graceful shutdown), `render(req, res, page, { status, title, props, ssr, document })` and `build`.

### `router.GET_REACT(component, options?)`

| Option | Description |
|---|---|
| `path` | Path below the route file's URL, e.g. `/:id`. Default `/`. |
| `title` | Override the page `<title>`: a string, or `(props, req) => string`. |
| `props` | Static object, or `(req, res, injected, repo, db) => props` (sync/async). Serialized into the shell. May hold promises, see [Streaming](#streaming-slow-data). |
| `status` | Response status. Default `200`; one set by `props` wins. |
| `document` | Per-request additions to this page's HTML document. |
| `clientNavigation` | Override `react({ clientNavigation })` for this page. |
| `summary` | OpenAPI summary for the route. |
| `ssr` | Override the rendering mode for this route. `true` server-renders + hydrates, `'stream'` also sends the page before its slow data is there, `false` forces CSR. Defaults to the extension-level `ssr` option. |
| `prefetch` | `false`: never prefetch this page, so `props` only runs for a real visit. Default `true`. |

An unknown `component` is logged as an error at boot, with the closest existing page name.

### `@expressjs-kusto/react/client` (in pages)

| Export | Description |
|---|---|
| `useKustoNavigation()` | `{ state: 'idle' \| 'loading', location }` of the client-side navigation in progress. Idle during SSR. |
| `prefetch(href)` | Warm up a same-origin page (its data and code). No-op on the server or for other origins. |
| `clearPrefetch(href?)` | Forget prefetched pages (all, or one), so the next navigation asks the server. |
| `setUrl(to, { replace, state }?)` | Change the URL and keep the page, without a request. Ignored while Back or Forward is loading another page. |
| `reload()` | Promise. Ask for the current page's props again; the page keeps its state. |
| `useLeaveGuard(active, ask?)` | Ask before the page is left. `ask`: the question, or `(leave) => void`. Returns `release()`. |
| `publicEnv(name)` | Value of a variable listed in `react({ publicEnv })`, on the server and in the browser. |

Pages may also import CSS files and static assets (images, fonts). They are emitted as hashed
files, and a page's CSS is loaded before the page is shown.

## Building & dev

- **Dev**: everything is built on server boot (when not in production). After that, saving a
  page, or any file a page imports (components outside `pagesDir` included), rebuilds and **live-reloads** open pages. A build error shows in an
  overlay in the browser (file, line, source), and the last good build keeps being served.
  Dev builds go to `<outDir>-dev` and never touch a production build.
- **Which mode runs.** `NODE_ENV=production` (or `prod`) serves the production build. Any other
  value, or none, is dev mode, which publishes source maps. As a safety net, an unknown value such as
  `staging`, or a machine without the page sources, serves an existing production build and logs a
  warning.
- **Production**: build ahead of serving:

  ```bash
  npx kusto extensions build --production
  ```

  This runs the extension's `onBuild` hook (esbuild). It writes content-hashed files to
  `<outDir>` (`client-HASH.js`, `chunks/`, `assets/`, `styles-HASH.css`) and a private
  `manifest.json` next to the server bundle. Hashed files are served with
  `Cache-Control: public, max-age=31536000, immutable`, so browsers and CDNs cache them forever,
  and a new deploy never serves stale code. Hashed files left over from the previous build are
  deleted (other files in `outDir` are never touched).
  A failing build exits non-zero (fail-fast): a page that doesn't compile, a stylesheet error, a
  missing `pagesDir` you configured, or a broken server bundle when `ssr: true` is the default.

## How it works

1. `GET_REACT('Home')` registers a `GET` route that responds with an HTML shell. The shell
   contains `#root`, a JSON boot-data block (page, props, render mode, build id), stylesheet
   links, `modulepreload` links for the page's chunks, and the client entry as a module script.
   When `ssr` is on, `#root` is filled with the server-rendered markup (`renderToString` inside
   a `StaticRouter`). With `ssr: 'stream'`, `renderToPipeableStream` writes that markup in pieces, and
   each value that comes late follows in a `<template>` element, which the runtime takes out.
2. `onBuild` (and dev boot) discover every page under `pagesDir` and bundle them with
   **esbuild**. That produces an ES-module client with one lazily loaded chunk per page, plus a
   Node CJS **server bundle** (with React externalized) for SSR. A single React instance is
   shared by the runtime and every page.
3. In the browser, the runtime loads the page's chunk, then either **hydrates** the server
   markup (`hydrateRoot`) or renders fresh (`createRoot`), inside a `react-router` `<Router>`.
4. **Navigation.** The runtime fetches the target URL with the `X-Kusto-React-Nav: 1` header.
   The `GET_REACT` route answers `{ page, props, title, build, css }` as JSON (with
   `Vary: X-Kusto-React-Nav` and `Cache-Control: private, no-store`). The page's chunk and CSS
   load, and only then is the page swapped in and the URL pushed.

## Changelog

### 0.12.0

New: `ssr: 'stream'` and `streamTimeout`, for pages that do not wait for their slow data. See
[Streaming slow data](#streaming-slow-data). `onError` gets the name of the failed promise in `prop`.

Changes that can affect an existing app:

- A promise directly among the `props` now reaches the page as a promise, in every mode. It used to
  arrive as `{}`. This also holds for query objects that run when they are awaited (Prisma, Knex).

Fixed:

- Back onto a URL only an earlier page knew could leave the current page on screen, when the props of
  the earlier one are not kept (`clientNavigation: false`) and the tab had been reloaded in between.

### 0.11.0

New: `ext.render()`, `ext.build`, `isClientNavigation()`; `path`, `status`, `document` and
`clientNavigation` on `GET_REACT`; `props(req, res, injected, repo, db)`; `title` as a function;
`document`, `app`, `clientNavigation`, `onError`, `esbuild`, `publicEnv` and head tags in `react()`;
layouts; `reload()`, `setUrl()`, `useLeaveGuard()` and `publicEnv()` in pages.

Changes that can affect an existing app:

- The status `props` sets with `res.status(...)` is now sent. It used to be overwritten with `200`.
- A `<Link>` to a page that answers `404` or another error status **with a page** shows that page
  without a document load.

Fixed:

- Two quick Backs could leave the previous page on screen under the new URL (mostly in Safari).
- The build failed when `views` itself is a link to another folder.
- Old files of a top-level `index.tsx` were never removed from the output folder.

### 0.10.0

Changes that can affect an existing app:

- **Prefetch now works on every page.** Before, only links to `/` were prefetched and intercepted,
  because the route list was incomplete. `props` can therefore run on hover. Opt out per page
  (`prefetch: false`), per link (`data-kusto-prefetch="false"`) or globally (`navigation.prefetch`).
- **Page CSS no longer leaks.** CSS imported by one page used to apply to all pages. If you relied
  on that, move it to `views/app.css`.
- **The production build fails** on a stylesheet error, a missing configured `pagesDir`, and a
  broken server bundle when `ssr: true` is the default. These used to be log lines.
- `NODE_ENV=prod` now means production, as in the framework core: it needs a build.
- Dev builds moved to `<outDir>-dev` and `<outDir>-server-dev`.
- A `<Link>` to a `GET_REACT` page that answers `404` loads the document instead of keeping the old
  page on screen.
- Pages are sent as `private, no-cache` (was `no-cache`), and a stricter value you set is kept.
- `prefetchTtl` defaults to 5 seconds (was 30).

Fixed: a page that throws no longer leaves a dead, blank app; links to a page's own URL work after
`history.pushState`; same-page `#fragment` links with `anchors`; redirects inside `props`; one broken
module turning SSR off for all pages; CSS Modules with SSR; page HTML replacing the boot data.

New: `serverOutDir`, `serverOnly`, `GET_REACT(..., { prefetch: false })`, `clearPrefetch()`.

## Roadmap

- ~~**SSR + hydration**~~ — shipped; see [Server-side rendering](#5-server-side-rendering-optional).
- ~~**Client-side navigation, prefetch, code splitting, live reload**~~ — shipped.
- ~~**Streaming SSR**~~ — shipped; see [Streaming slow data](#streaming-slow-data).

## Publishing

```bash
npm run build          # emits dist/ with .d.ts (also runs on prepublishOnly)
npm publish --access public
```

The package publishes only `dist/` (+ `README`/`LICENSE`). Requires the `@expressjs-kusto` npm
scope to exist and your account to have publish rights.

## License

MIT
