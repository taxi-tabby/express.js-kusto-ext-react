# Streaming SSR Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `ssr: 'stream'` sends the ready part of a page at once and the values of `props` that are promises later, in the same response.

**Architecture:** `props` is split into plain values and deferred ones (`Deferred`). The server bundle gains `streamPage` (`renderToPipeableStream`); the extension writes our shell around React's markup, then late data and late HTML. The browser runtime turns late data into the promises the page reads. Wherever nothing can be streamed, the server waits and the browser gets settled promises.

**Tech Stack:** TypeScript, React 18/19 `react-dom/server`, react-router 6.4+/7 `<Await>`, Express 4/5, esbuild, jest.

**Spec:** [2026-12-26-streaming-ssr-design.md](../specs/2026-12-26-streaming-ssr-design.md)

**Done.** What turned out differently is in the spec under "Found while building". In the interfaces below
that means: `BootData.stream` is the time limit in ms (`null`: none), `ShellParams.stream` is
`{ nonce, timeout }`, a page ends with `LATE_END`, and `receiveLate(deferred, timeout)` returns
`{ promises, onBroken, stop }`.

## Global Constraints

- `ssr: true` and `ssr: false` without promises in `props` produce byte-for-byte what they produce today.
- No new dependency. Peer ranges stay: `react >=18`, `react-router-dom >=6`, `express ^4.18 || ^5`, Node `>=20`.
- `streamTimeout` defaults to `10_000` ms. `Infinity` means no limit.
- The browser never gets the message of a server error: the text is `This part of the page could not be loaded.`
- Only the response of a page that is really streamed has its CSP header changed.
- `src/constants.ts`, `src/settled.ts` and `src/late.ts` run in the browser: no Node imports.
- Mock responses in tests have only a few methods: keep optional calls (`res.set?.(…)`).
- No commits: they were not asked for. A task ends when its tests pass.

## Review Focus

1. A query without `await` (Prisma, Knex: a lazy object with `then`) starts and arrives like a promise. → Task 1
2. A value that fails before anyone reads it never becomes an unhandled rejection, which ends the process. → Task 1
3. A value JSON cannot hold (`BigInt` from a database driver) fails its own part only. → Task 1
4. A slow reader and a big shell: pieces keep their order. A compressing middleware is flushed. → Task 3
5. The server goes away in the middle: missing parts show their error, not the fallback for good. → Task 5

---

### Task 1: Deferred values

**Files:** create `src/settled.ts`, `src/deferred.ts`, `test/deferred.test.ts`; modify `src/constants.ts`.

**Interfaces (produces):**

```ts
// constants.ts
interface DeferredResult { value?: unknown; error?: string }   // {}: the value was undefined
LATE_ATTR = 'data-kusto-late'; INLINE_FLAG = '__KUSTO_INLINE__'
LATE_ERROR = 'This part of the page could not be loaded.'
BootData.deferred?: Record<string, DeferredResult | null>      // null: still to come
BootData.stream?: boolean
NavPayload.deferred?: Record<string, DeferredResult>
// settled.ts: readable at once by use() (status/value/reason) and <Await> (_tracked/_data/_error)
settledPromise(result: DeferredResult): Promise<unknown>
// deferred.ts
class Deferred {
  static from(props: Record<string, unknown>, timeout: number): Deferred | null  // null: no promise in it
  readonly props: Record<string, unknown>           // the plain ones
  get waiting(): boolean
  results(): Record<string, DeferredResult | null>
  promises(): Record<string, Promise<unknown>>      // for the server render; settle with what the browser gets
  all(): Promise<void>
  onSettled(fn: (name: string, result: DeferredResult) => void): void  // from now on
  onFailure(fn: (name: string, error: unknown) => void): void          // also earlier ones
  abandon(): void                                   // nobody waits any more: no reports, no timer
}
```

- [x] **Step 1: Write the failing tests** (`test/deferred.test.ts`)
  - `props without a promise need nothing`: `Deferred.from({ a: 1 }, 1000)` is `null`
  - `values are what the browser will see`: a `Date` and `undefined` in the value give the ISO string and no key, in `results()` and from `promises()`
  - `a lazy query is started`: `{ then: fn }` calls `fn` once, value arrives
  - `a failed value`: `results()` is `{ x: { error: LATE_ERROR } }`; `promises().x` rejects with exactly that message; `onFailure` gets the original error, also when added later
  - `BigInt and cycles fail only their own value`
  - `never an unhandled rejection`: a rejecting value nobody reads, `process.on('unhandledRejection')` stays silent
  - `timeout`: after 20 ms a pending value is `{ error: LATE_ERROR }`, `onFailure` gets an error naming `streamTimeout`; a later result changes nothing; `Infinity` sets no timer
  - `abandon` stops the reports
  - `settledPromise is readable at once` by `renderToString` with `<Await>` and, on React 19, `use()`
- [x] **Step 2:** `npx jest test/deferred.test.ts` fails: modules missing
- [x] **Step 3:** Implement. Each value goes through `JSON.parse(JSON.stringify(v))` once; the first outcome wins
- [x] **Step 4:** `npx jest test/deferred.test.ts` passes

### Task 2: Nonce for a strict CSP

**Files:** create `src/csp.ts`, `test/csp.test.ts`.

**Interfaces (produces):**

```ts
extendPolicy(header: string, nonce: string): string   // several policies in one header, comma separated
allowNonce(res: any, nonce: string): void             // both CSP headers, string or array values
scriptsForbidden(res: any): boolean                   // script-src 'none', or sandbox without allow-scripts
```

- [x] **Step 1: Write the failing tests** as a table (`N` is `'nonce-abc'`)

| Header | Result |
|---|---|
| `script-src 'self'` | `script-src 'self' N` |
| `script-src 'self'; script-src-elem 'self' https://a.b` | only `script-src-elem` gets it |
| `default-src 'self'; img-src *` | adds `script-src 'self' N`, `default-src` stays |
| `script-src 'unsafe-inline'` | unchanged (a nonce would switch `'unsafe-inline'` off) |
| `script-src 'unsafe-inline' 'sha256-x'`, `… 'strict-dynamic'` | gets it |
| `script-src 'self' 'nonce-abc'`, `img-src *` | unchanged |
| `script-src 'self', script-src https:` | both policies get it |
| `Script-Src 'self'` | gets it, name kept |

  plus: arrays and `Content-Security-Policy-Report-Only` are extended; no header stays absent; `scriptsForbidden` is true for `script-src 'none'`, `default-src 'none'`, `sandbox`, false for `sandbox allow-scripts` and for report-only
- [x] **Step 2:** fails: module missing → **Step 3:** implement → **Step 4:** `npx jest test/csp.test.ts` passes

### Task 3: The stream itself

**Files:** create `src/streaming.ts`, `test/streaming.test.ts`; modify `src/serverBundle.ts`, `src/shell.ts`, `test/shell.test.ts`, `test/serverBundle.test.ts`.

**Interfaces:**

```ts
// serverBundle.ts: the bundle exports streamPage next to renderPage, both build the same tree
interface PageStreamOptions { nonce?: string; progressiveChunkSize?: number; onShellReady?(): void; onShellError?(e: unknown): void; onAllReady?(): void; onError?(e: unknown): string | void }
interface PageStream { pipe(destination: any): unknown; abort(reason?: unknown): void }
type StreamPage = (name: string, props: Record<string, unknown>, url: string, env: Record<string, string> | undefined, options: PageStreamOptions) => PageStream
// shell.ts
ShellParams.deferred?: Record<string, DeferredResult | null>
ShellParams.streamNonce?: string      // set: sent in pieces. Adds the inline probe, `async`, `stream: true`
renderShellParts(params: ShellParams): { start: string; rest: string; end: string }  // renderShell = start + ssrHtml + rest + end
renderLateData(name: string, result: DeferredResult): string
// streaming.ts
class PageRender {
  constructor(start: (o: PageStreamOptions) => PageStream, opts: { nonce: string; timeout: number })
  readonly shell: Promise<void>   // rejects when the shell cannot be rendered
  readonly all: Promise<void>     // never rejects
  readonly complete: boolean
  markup(): string                // when complete: the whole markup
  onFailure(fn: (error: unknown) => void): void  // parts that failed, also earlier ones; not our own LATE_ERROR
  stop(): void                    // the visitor left
}
sendInPieces(res: any, render: PageRender, html: { start: string; rest: string; end: string }, deferred: Deferred | null): Promise<void>
isCrawler(req: any): boolean
```

- [x] **Step 1: Write the failing tests**
  - shell: `renderShell` output is unchanged for today's parameters; with `streamNonce` the script is `async`, the probe carries the nonce and comes before it, boot data has `ssr`, `stream` and `deferred`; `renderLateData` keeps `'`, `<`, `&` from ending the attribute
  - bundle: `streamPage` renders app, layouts and page like `renderPage`; an unknown page throws
  - `PageRender`: complete page → `complete`, `markup()` equals `renderPage`'s; big finished `<Suspense>` parts stay in place; shell error rejects `shell`; part error reaches `onFailure` once, a deferred failure does not; hanging part is given up after `timeout` + 1000 ms
  - `sendInPieces`: order `start`, shell, `rest`, late data before its HTML, `end`; a reader that stalls gets the same bytes; `flush` is called for every piece; `close` stops the render
  - `isCrawler`: Googlebot, Yeti, Daum, `facebookexternalhit … kakaotalk-scrap`, bingbot, Slackbot true; Chrome, Safari, a CUBOT phone, no user agent false
- [x] **Step 2:** they fail → **Step 3:** implement (React's `destination` is an object that writes straight to `res`, so its writes and ours share one queue; `progressiveChunkSize: Infinity`) → **Step 4:** `npx jest test/streaming test/shell test/serverBundle` passes

### Task 4: The extension

**Files:** modify `src/reactExtension.ts`, `src/types.ts`, `src/index.ts`, `src/augment.ts`; create `test/streamingServer.test.ts` (real Express, real bundle).

**Interfaces (produces):** `ssr?: boolean | 'stream'` (three options types); `ReactExtensionOptions.streamTimeout?: number`; `ReactErrorContext.prop?: string`.

- [x] **Step 1: Write the failing tests**
  - first piece arrives before a 300 ms value and holds shell, fallback and boot data `deferred: { reviews: null }`; the last holds late data, late HTML, `</html>`
  - page without anything late: same HTML as `ssr: true`, `ETag`, CSP untouched
  - links, `reload()`, crawlers, `ssr: true`, `ssr: false`: one answer with every value; crawler HTML has no `<script>` of React and no `hidden` part
  - CSP `script-src 'self'`: header and React's scripts share one nonce, new for each response; the app's nonce is used when there is one; tags of `document` get none; `script-src 'none'` gives a complete page
  - failing value: other parts arrive, HTML has `LATE_ERROR` and never the original; `onError` gets the original with `phase: 'props'`, `prop`, after `headersSent`, for documents and links alike; `throw` and `res.send` in `onError` change nothing
  - failing part: `onError` `phase: 'render'`; failing shell: CSR page with all values
  - `streamTimeout: 100`; visitor leaves → no log, no `onError`; `HEAD` does not wait; old bundle without `streamPage` → like `ssr: true`
  - `ext.render(…, { ssr: 'stream' })`; `react({ ssr: 'stream' })` with a route's `ssr: false`; `requireServer` stays on for `'stream'`
- [x] **Step 2:** they fail → **Step 3:** implement → **Step 4:** `npx jest test/streamingServer test/serverFeatures test/reactExtension test/hardening` passes

### Task 5: The browser

**Files:** create `src/late.ts`, `test/streamingRuntime.test.ts` (jsdom); modify `src/runtime.ts`.

**Interfaces (produces):**

```ts
receiveLate(deferred: Record<string, DeferredResult | null>, onLost: (promises: Record<string, Promise<unknown>>) => void): { promises(): Record<string, Promise<unknown>>; stop(): void }
revive(payload: NavPayload): NavPayload   // deferred values as settled promises among the props
```

- [x] **Step 1: Write the failing tests**
  - boot with `deferred: { reviews: null }`: fallback, then the content once a `<template data-kusto-late>` is added to `<body>`; the element is removed; one inside `#root` is ignored
  - a value that is there at boot shows without a fallback
  - an error shows the `errorElement` with `LATE_ERROR`
  - `DOMContentLoaded` with a value missing: `errorElement` instead of the fallback
  - `stream: true` without the inline flag: rendered by the browser, one console warning
  - a link to a page with deferred values never shows its fallback; `history.state` has no `kusto`; Back from a client-only route brings the page back
  - `reload()` with deferred values; a link while values are missing: later pieces change nothing
  - reload of a page that is still arriving: scrolls again as it grows, not after the visitor scrolled
- [x] **Step 2:** they fail → **Step 3:** implement → **Step 4:** `npx jest test/streamingRuntime test/runtime test/clientFeatures` passes

### Task 6: Real browser, React 19, documentation

**Files:** modify `.github/workflows/test.yml`, `README.md`; the browser check stays in the scratch folder.

- [x] **Step 1:** Built package, framework's default CSP, React 18.3.1 and 19.3.1: first paint before the slow value, a button that works before it, content and hydration without console errors, links, Back, a blocked nonce, a server that dies, scroll after a reload
- [x] **Step 2:** Whole suite with React 19 in a copy; add that job to CI
- [x] **Step 3:** README: §5 (streaming), §8, §10, §11, both tables, "How it works", changelog 0.12.0, roadmap. The version itself is bumped at release
- [x] **Step 4:** `npm run typecheck`, the whole suite, `npm run build`, then a fresh review of the whole change
