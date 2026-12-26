# Streaming SSR — Design

Date: 2026-12-26. Approach and design approved in conversation.

## Goal

Better time to first byte (TTFB) on large pages: send the part of a page that is ready at once, and the
slow part later in the same response. This closes the last open roadmap item, "Streaming SSR
(`renderToPipeableStream` with Suspense)".

## What was measured first

| Page whose data takes 400 ms | First byte |
|---|---|
| Today (`renderToString`) | 411 ms |
| Only swapped to `renderToPipeableStream` | 408 ms |
| Slow data passed on as a promise | 0.2 ms |

- **Swapping the API is not enough.** `props` is awaited before anything is rendered, so the slow data has
  to be let through as a promise. Rendering time itself hardly matters (8000 rows: 12 ms, first byte 10 ms).
- **The framework's default CSP breaks plain streaming.** React moves late content into place with inline
  scripts, and `script-src 'self'` blocks them: React 18 stays on the fallback for good, React 19 renders
  that part again in the browser and logs errors. With a nonce per response both work.
- Checked in a real browser with React 18.2, 18.3.1, 19.0 and 19.3.1, and react-router 6.4 and 7.18: the
  buttons of a page work while its slow part is still on the way, and hydration reports no error.

## Approaches

1. **Promise props, React streams into `#root` (chosen).** The shell stays ours, late HTML and late data
   follow it. Needs a nonce for React's inline scripts.
2. **Stream only the data.** No inline script, so no CSP question, and the same TTFB. But the late content is
   never in the server's HTML, so it is not streaming SSR.
3. **React renders the whole `<html>`.** The shell, `head`, `document` and the CSR page would have to be
   rebuilt around it, for no gain in TTFB.

## Behaviour

```tsx
router.GET_REACT('Product', {
  ssr: 'stream',
  props: async (req) => ({
    product: await getProduct(req.params.id), // sent first
    reviews: getReviews(req.params.id),       // sent when it is there
  }),
});

<Suspense fallback={<p>Loading…</p>}>
  <Await resolve={reviews} errorElement={<p>Not available.</p>}>   {/* or React 19's use() */}
    {(rows) => <Reviews rows={rows} />}
  </Await>
</Suspense>
```

- `ssr: boolean | 'stream'` on `react()`, `GET_REACT()` and `ext.render()`. `true` and `false` do what they
  do today.
- A **deferred value** is a promise (anything with `then`) among the top-level values of `props`. The page
  always gets a promise, so its code is the same wherever it is shown.
- Where nothing can be streamed, the server waits for the deferred values and sends everything at once: links,
  `reload()`, crawlers and link previews, `ssr: true`, `ssr: false`. The browser gets promises that are
  already settled, so no fallback flashes up.
- A page with nothing to wait for is sent exactly as with `ssr: true` (`ETag`, `304`, CSP untouched). So
  `react({ ssr: 'stream' })` is safe as a default for all pages.
- **Nonce:** the app's own (`nonce` option, `res.locals.cspNonce`), else one made for this response. When the
  response has a CSP that would block React's inline scripts, the nonce is added to `script-src` of that
  response only. The app's tags never get a nonce the app did not choose.
- **Failures:** if the shell cannot be rendered, the page falls back to CSR as today. A deferred value that
  fails affects only its own part (`errorElement`). The page gets a fixed text, never the original message.
  The original goes to the log and to `onError`.
- **`streamTimeout`** (default 10 s): a deferred value that takes longer counts as failed. A visitor who
  leaves ends the work, without an error report.

## Parts

| File | Change |
|---|---|
| `src/deferred.ts` (new) | Splits `props`, settles each value to what the browser will see (JSON), timeout |
| `src/csp.ts` (new) | Adds a nonce to a CSP header when inline scripts would be blocked |
| `src/streaming.ts` (new) | Runs React's stream: shell, late HTML, late data, end, abort |
| `src/settled.ts` (new) | A promise React and react-router can read at once. Shared with the browser |
| `src/serverBundle.ts` | The bundle also exports `streamPage` |
| `src/shell.ts` | The shell in two parts, for the HTML before and after React's |
| `src/reactExtension.ts` | Chooses between complete and streamed, reports late failures |
| `src/late.ts` (new) | The browser's side: takes late data out of the document, notices when it breaks off |
| `src/runtime.ts` | Gives late data to the page, revives the values of a navigation, keeps them in memory |

**Document order:** head, `<div id="root">`, React's shell, `</div>`, `bodyEnd` tags, boot data, the inline
script that starts the runtime (see "Found while building"), the module script (`async`, or hydration would
wait for the end), then late data and late HTML as they come, then `</body></html>`. React writes in one go,
so nothing of ours lands inside its markup.

**Late data** is a `<template data-kusto-late='{"name":…,"value":…}'>` directly in `<body>`. Attributes arrive
whole, it is not executable (no CSP question), and one inside `#root` is ignored, like fake boot data today.

## Decisions made while writing this down

- The option is called `streamTimeout`, as in React Router, and also limits the wait of links and crawlers.
- `onError` gets late failures only when the page has been sent (phase `props`, with the value's name in
  `prop`). So nothing it does to the response can cut the page off, however the page was requested.
- Deferred values are never written to `history.state` (it cannot hold promises). They stay in memory.
- If inline scripts turn out to be blocked anyway (a proxy that adds its own CSP), the browser renders the
  page itself from the streamed data and says so in the console, instead of hanging on the fallback.
- Crawlers are told by their user agent, including Naver, Daum and KakaoTalk.
- Reloading a page restores the scroll position also when its content arrives late.

## Found while building

- **A connection that breaks off has no event** in Chromium and WebKit (measured, Firefox has one):
  `readyState` stays `'loading'` for good. So the browser gives up when nothing came for `streamTimeout` + 5 s,
  and takes a value that comes later after all. The last piece of a page says that it is the last
  (`<template data-kusto-late='{}'>`), because a page can also break off between a value and the HTML made
  from it.
- **WebKit holds an `async` script back until the document has ended**, a module too, even when the page is
  painted already. An `import()` from an inline script runs at once. So the inline script of a streamed page
  starts the runtime, and the script element stays for a policy that blocks inline scripts. WebKit also paints
  a page that is still arriving only when it has a few hundred characters of text (210 were too few, 400 enough).
- React 18 reports an error nobody caught when a page updates before its late part is there ("received an
  update before it finished hydrating"). It only means that the browser renders that part, so streamed pages
  do not pass it on. All other errors of that kind are reported as before.
- At most 50 pages with deferred values stay in memory, as many entries as browsers keep.
- Back onto an entry whose page was only in the memory of an earlier document loads that URL. This also
  repairs `clientNavigation: false` pages, whose props are not kept either.

## Not included

- Links that show the next page before its slow data is there. Can be added later without an API change.
- Promises nested deeper in `props`; other serialization than JSON.
- Rendering at build time, and caching of streamed pages.

## Testing

- Unit tests for the new modules, real Express servers with real bundles for the server side (order and time
  of the chunks), jsdom for the runtime.
- The whole suite with React 18 and with React 19, also in CI.
- Real browsers under the framework's default CSP, with both: Edge, and the engines of Firefox and Safari.
