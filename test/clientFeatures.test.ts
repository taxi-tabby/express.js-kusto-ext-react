/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { boot, compileRoutes } from '../src/runtime';
import { prefetch, publicEnv, reload, setUrl, useLeaveGuard } from '../src/client';
import type { BootData } from '../src/constants';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const act: (fn: () => unknown) => Promise<void> = (React as any).act;
const h = React.createElement;

let mounts: Record<string, number>;
const counted = (name: string) => function Counted({ children, page, pageProps }: any) {
    React.useEffect(() => { mounts[name] = (mounts[name] ?? 0) + 1; }, []);
    return h('div', { id: name, 'data-page': page, 'data-n': pageProps.n }, children);
};
const Shell = counted('shell');
const AppRoot = counted('app');

let ask: string | ((leave: () => void) => void) | undefined;
let release: () => void;
let go: (to: string) => void;
function Edit(p: any) {
    const [draft, setDraft] = React.useState('');
    release = useLeaveGuard(draft !== '', ask);
    go = useNavigate();
    return h('div', null, h('h1', null, `edit ${p.n} ${draft}`), h('button', { id: 'type', onClick: () => setDraft('dirty') }), h('button', { id: 'clean', onClick: () => setDraft('') }),
        h(Link, { id: 'link', to: '/b' }), h('a', { id: 'anchor', href: '/b' }));
}
(Edit as any).layout = Shell;
let lists = 0;
function List(p: any) {
    const [id] = React.useState(() => ++lists);
    const loc = useLocation();
    return h('div', null, h('h1', null, `list ${p.n} at ${loc.pathname}${loc.search} #${id}`), h(Link, { id: 'home', to: '/list' }));
}
(List as any).layout = [Shell];
let onMount: (() => void) | undefined;
function Mount(p: any) { React.useEffect(() => onMount?.(), []); return h('h1', null, `mount ${p.n} at ${useLocation().search}`); }
function Bare() { return h('h1', null, 'bare'); }
function Crash(): React.ReactElement { throw new Error('crash'); }

type Reply = { status?: number; body?: unknown; type?: string; delay?: number; gate?: Promise<unknown>; opaque?: boolean; fail?: boolean };
let routes: Record<string, Reply>;
let calls: { url: string; headers: Record<string, string> }[];
const page = (name: string, props: any = {}, extra: any = {}): Reply => ({ body: { __kusto: 1, build: 'B', page: name, props, title: name }, ...extra });
let adapter: { assign: jest.Mock; replace: jest.Mock; reload: jest.Mock };
let dispose: (() => void) | null = null;
/** Time, then some turns of the event loop: what a due timer started may need several on a busy machine. */
const wait = (ms = 0) => act(async () => {
    await new Promise((r) => setTimeout(r, ms));
    for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 1));
});
const click = (sel: string) => act(async () => { document.querySelector(sel)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
const h1 = () => document.querySelector('h1')?.textContent;
const url = () => window.location.pathname + window.location.search;
/** Navigate with a plain link, whatever page is on screen. */
const go2 = async (to: string) => { document.body.insertAdjacentHTML('beforeend', '<a id="tmp"></a>'); document.querySelector('#tmp')!.setAttribute('href', to); document.querySelector('#tmp')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); document.querySelector('#tmp')!.remove(); await new Promise((r) => setTimeout(r, 0)); };
/** jsdom moves asynchronously and fires a real popstate. */
const move = async (delta: number) => {
    let pops = 0;
    const count = () => { pops++; };
    window.addEventListener('popstate', count);
    window.history.go(delta);
    // Until no popstate follows any more: holding a guarded page takes several.
    for (let seen = -1, i = 0; i < 50 && (pops === 0 || pops !== seen); i++) { seen = pops; await wait(10); }
    window.removeEventListener('popstate', count);
};

async function start(name: string, at: string, over: Partial<BootData> = {}, app = false): Promise<void> {
    // A push, so that history traversal in one test cannot reach the entries of another.
    window.history.pushState(null, '', at);
    document.body.innerHTML = '<div id="root"></div>';
    const data: BootData = { page: name, props: { n: 1 }, ssr: false, build: 'B', navigation: { prefetch: false, prefetchTtl: 5000, anchors: true }, routes: ['/a', '/b', '/list', '/crash', '/gone', '/bare'], ...over };
    const loaders: any = {};
    for (const [k, c] of Object.entries({ Edit, List, Bare, Crash, Mount })) loaders[k] = async () => ({ default: c });
    await act(async () => { dispose = await boot({ loaders, data, adapter, ...(app ? { app: async () => ({ default: AppRoot }) } : {}) }); });
}

beforeEach(() => {
    mounts = {}; calls = []; ask = undefined; onMount = undefined; lists = 0;
    window.sessionStorage.clear();
    window.scrollTo = jest.fn() as any;
    adapter = { assign: jest.fn(), replace: jest.fn(), reload: jest.fn() };
    routes = { '/a': page('Edit', { n: 2 }), '/b': page('List', { n: 5 }), '/list': page('List', { n: 9 }), '/crash': page('Crash'), '/bare': page('Bare') };
    (globalThis as any).fetch = jest.fn(async (abs: string, init: any) => {
        const u = abs.slice(window.location.origin.length);
        calls.push({ url: u, headers: init.headers });
        const r = routes[u] ?? routes[u.split('?')[0]] ?? { status: 404, type: 'text/html' };
        await r.gate;
        if (r.delay) await new Promise((res) => setTimeout(res, r.delay));
        if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        if (r.fail) throw new TypeError('offline');
        // What `redirect: 'manual'` gives for any redirect.
        if (r.opaque) return { type: 'opaqueredirect', status: 0, ok: false, redirected: false, headers: { get: () => null } };
        const status = r.status ?? 200;
        return { status, ok: status < 300, redirected: false, headers: { get: () => r.type ?? 'application/json' }, json: async () => r.body };
    });
});
afterEach(async () => { await act(async () => dispose?.()); dispose = null; jest.restoreAllMocks(); });

describe('app and layouts', () => {
    it('stay mounted between pages that use them, with the new page and props', async () => {
        await start('Edit', '/a', {}, true);
        expect(document.querySelector('#app > #shell > div > h1')).not.toBeNull();
        await click('#link');
        expect(h1()).toContain('list 5');
        expect(mounts).toEqual({ app: 1, shell: 1 });
        expect(document.querySelector<HTMLElement>('#app')!.dataset).toMatchObject({ page: 'List', n: '5' });
        await act(async () => { routes['/list'] = page('Bare'); });
        await click('#home');
        expect(document.querySelector('#shell')).toBeNull();
        expect(mounts.app).toBe(1);
    });

    it('the app survives a page that throws', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await start('Edit', '/a', {}, true);
        await act(async () => go('/crash'));
        expect(document.querySelector('#app')).not.toBeNull();
        expect(h1()).toBeUndefined();
        expect(mounts.app).toBe(1);
    });

    it('publicEnv reads only what the server sent', async () => {
        await start('Edit', '/a', { env: { TZ_NAME: 'Asia/Seoul' } });
        expect([publicEnv('TZ_NAME'), publicEnv('OTHER'), publicEnv('constructor')]).toEqual(['Asia/Seoul', undefined, undefined]);
    });
});

describe('setUrl', () => {
    it('changes the URL without a request, also on Back and Forward', async () => {
        await start('List', '/list');
        await act(async () => setUrl('?folder=1'));
        await act(async () => setUrl('?folder=2', { state: { a: 1 } }));
        expect(h1()).toBe('list 1 at /list?folder=2 #1');
        await move(-1);
        expect(h1()).toBe('list 1 at /list?folder=1 #1');
        await move(-1);
        expect(h1()).toBe('list 1 at /list #1');
        await move(2);
        expect(h1()).toBe('list 1 at /list?folder=2 #1');
        await act(async () => setUrl('?folder=3', { replace: true }));
        expect(url()).toBe('/list?folder=3');
        expect(calls).toEqual([]);
    });

    it('a link to the page\'s own URL starts the page over; Back from another page asks the server', async () => {
        await start('List', '/list');
        await act(async () => setUrl('?folder=1'));
        await click('#home');
        expect(h1()).toBe('list 9 at /list #2');
        await act(async () => setUrl('?folder=1'));
        routes['/list'] = page('Bare');
        await click('#home');
        expect(h1()).toBe('bare');
        routes['/list'] = page('List', { n: 7 });
        await move(-1);
        expect(h1()).toContain('list 7 at /list?folder=1');
        calls = [];
        await move(-1); // the page was loaded for ?folder=1, so its older entry is asked for again
        expect(calls.map((c) => c.url)).toEqual(['/list']);
    });

    it('works in the first effect of the page, also on a document load', async () => {
        onMount = () => { setUrl('?tab=1', { replace: true }); void reload(); };
        routes['/list'] = page('Mount', { n: 'fresh' });
        await start('Mount', '/list');
        await wait();
        expect([h1(), url()]).toEqual(['mount fresh at ?tab=1', '/list?tab=1']);
    });

    it('is ignored while Back is loading another page', async () => {
        await start('Edit', '/a');
        await act(async () => go('/b'));
        let open!: () => void;
        routes['/a'] = page('Edit', { n: 2 }, { gate: new Promise<void>((res) => { open = res; }) });
        await move(-1);
        await act(async () => setUrl('/b?q=x'));
        open();
        await wait();
        expect([h1(), url()]).toEqual(['edit 2 ', '/a']);
    });

    it('two Backs before React renders end on the second page', async () => {
        await start('Edit', '/a');
        await act(async () => { window.history.pushState(null, '', '#x'); window.dispatchEvent(new PopStateEvent('popstate')); });
        await act(async () => go('/b'));
        await move(-1);
        await act(async () => {
            // Answered and shown, but not rendered yet, when the next popstate comes.
            window.history.go(-1);
            await new Promise((r) => setTimeout(r, 20));
        });
        await wait();
        expect([h1(), url()]).toEqual([expect.stringContaining('edit'), '/a']);
    });

    it('leaves the state of entries the app made alone', async () => {
        await start('List', '/list');
        window.history.pushState([1, 2], '', '/list?x=1');
        await act(async () => go2('/a'));
        await move(-1);
        expect([h1(), window.history.state]).toEqual([expect.stringContaining('list 9'), [1, 2]]);
    });

    it('does not take entries made with a copy of history.state for its own', async () => {
        await start('List', '/list');
        window.history.pushState(window.history.state, '', '/list?t=2');
        window.history.pushState(window.history.state, '', '/list?t=3');
        await move(-1);
        expect(calls.map((c) => c.url)).toEqual(['/list?t=2']);
    });

    it('refuses other sites', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await start('List', '/list');
        await act(async () => setUrl('https://evil.example/'));
        expect(url()).toBe('/list');
        expect(spy).toHaveBeenCalled();
    });
});

describe('reload', () => {
    it('brings new props and keeps the page, its state and history', async () => {
        await start('List', '/list');
        await act(async () => setUrl('?f=1'));
        await act(async () => { await reload(); });
        expect(calls.map((c) => c.url)).toEqual(['/list?f=1']);
        expect(h1()).toBe('list 9 at /list?f=1 #1');
        expect((window.history.state as any).kusto.props).toEqual({ n: 9 });
        await move(-1);
        expect(h1()).toBe('list 9 at /list #1');
    });

    it('rejects and keeps the page when the server is down or broken; loads the document when refused', async () => {
        await start('List', '/list');
        for (const bad of [{ fail: true }, { status: 500 }]) {
            routes['/list'] = bad;
            await act(async () => { await expect(reload()).rejects.toThrow(/did not answer/); });
        }
        expect(h1()).toContain('list 1');
        expect(adapter.reload).not.toHaveBeenCalled();
        routes['/list'] = { status: 409 };
        await act(async () => { await reload(); });
        expect(adapter.reload).toHaveBeenCalledTimes(1);
    });

    it('uses the props of its own URL when setUrl shows a URL of another page', async () => {
        window.confirm = jest.fn(() => false);
        await start('Edit', '/a');
        await click('#type');
        await act(async () => setUrl('/b'));
        routes['/a'] = page('Edit', { n: 'fresh' });
        await act(async () => { await reload(); });
        expect([h1(), url()]).toEqual(['edit fresh dirty', '/b']);
        // The page's own URL now shows something else: that would lose the draft.
        routes['/a'] = page('Bare');
        await act(async () => { await reload(); });
        expect(h1()).toBe('edit fresh dirty');
        expect(window.confirm).toHaveBeenCalledTimes(1);
    });

    it('works on a document-only page without storing its props, and says it is no navigation', async () => {
        await start('Edit', '/a', { ephemeral: true });
        routes['/a'] = page('Edit', { n: 'SECRET' });
        await act(async () => { await reload(); });
        expect(h1()).toContain('SECRET');
        expect(calls[0].headers['X-Kusto-React-Reload']).toBe('1');
        expect(JSON.stringify(window.history.state)).not.toContain('SECRET');
    });

    it('asks for the page after Back onto its client-only route', async () => {
        await start('Edit', '/a');
        await act(async () => go('/a/sub'));
        await act(async () => go('/b'));
        await move(-1);
        expect([h1(), url()]).toEqual(['edit 1 ', '/a/sub']);
        calls = [];
        await act(async () => { await reload(); });
        expect([calls.map((c) => c.url), adapter.reload.mock.calls.length, h1()]).toEqual([['/a'], 0, 'edit 2 ']);
    });

    it('does not write into the entry Back is loading', async () => {
        await start('Edit', '/a');
        await act(async () => go('/a/sub'));
        await act(async () => go('/b'));
        routes['/b'] = page('List', { n: 'reloaded' }, { delay: 20 });
        routes['/a/sub'] = { status: 404, type: 'text/html', delay: 80 };
        await act(async () => { void reload(); });
        await move(-1);
        await wait(80);
        expect([h1(), url(), (window.history.state as any).kusto.page]).toEqual(['edit 1 ', '/a/sub', 'Edit']);
    });

    it('drops an answer that arrives after a navigation, and an earlier one of two', async () => {
        await start('List', '/list');
        routes['/list'] = page('List', { n: 'late' }, { delay: 40 });
        let done!: Promise<void>;
        await act(async () => { done = reload(); });
        await act(async () => { document.body.insertAdjacentHTML('beforeend', '<a id="x" href="/b"></a>'); });
        await click('#x');
        await act(async () => { await done; });
        expect(h1()).toContain('list 5 at /b');
    });
});

describe('useLeaveGuard', () => {
    it.each([['link', () => click('#link')], ['anchor', () => click('#anchor')], ['navigate()', () => act(async () => go('/b'))]])('asks on %s', async (_name, leave) => {
        const confirm = jest.fn(() => false);
        window.confirm = confirm;
        await start('Edit', '/a');
        await click('#type');
        await leave();
        expect([confirm.mock.calls.length, h1(), url(), calls.length]).toEqual([1, 'edit 1 dirty', '/a', 0]);
        confirm.mockReturnValue(true);
        await leave();
        expect([confirm.mock.calls.length, url()]).toEqual([2, '/b']);
    });

    it('asks on Back and Forward and stays on the entry until agreed', async () => {
        let leave!: () => void;
        ask = (l) => { leave = l; };
        await start('List', '/list');
        await act(async () => { document.body.insertAdjacentHTML('beforeend', '<a id="x" href="/a"></a>'); });
        await click('#x');
        await click('#type');
        calls = [];
        await move(-1);
        await wait(30);
        expect([h1(), url(), calls.length]).toEqual(['edit 2 dirty', '/a', 0]);
        await act(async () => leave());
        await wait(30);
        expect([h1(), url()]).toEqual([expect.stringContaining('list 9'), '/list']);
        await move(1); // Forward is still there
        expect(url()).toBe('/a');
    });

    it('holds the page across an entry the app made itself', async () => {
        window.confirm = jest.fn(() => false);
        await start('List', '/list');
        window.history.pushState(null, '', '/list?raw');
        await act(async () => { document.body.insertAdjacentHTML('beforeend', '<a id="x" href="/a"></a>'); });
        await click('#x');
        await click('#type');
        await move(-1);
        expect([h1(), url()]).toEqual(['edit 2 dirty', '/a']);
    });

    it('does not ask when inactive, released, or for setUrl', async () => {
        const confirm = jest.fn(() => false);
        window.confirm = confirm;
        await start('Edit', '/a');
        await click('#type');
        await act(async () => setUrl('?tab=2'));
        await move(-1);
        expect(confirm).not.toHaveBeenCalled();
        await act(async () => { release(); go('/b'); });
        expect([confirm.mock.calls.length, url()]).toEqual([0, '/b']);
    });

    it('knows the page\'s entry after the app has replaced its state', async () => {
        const confirm = jest.fn(() => false);
        window.confirm = confirm;
        await start('List', '/list');
        await act(async () => go2('/a'));
        window.history.replaceState(null, '', '/a');
        await click('#type');
        for (let i = 1; i <= 3; i++) {
            await move(-1);
            expect([confirm.mock.calls.length, h1(), url()]).toEqual([i, 'edit 2 dirty', '/a']);
        }
        confirm.mockReturnValue(true);
        await move(-1);
        expect(url()).toBe('/list');
    });

    it('a link refused while Back was loading leaves the page on its own URL', async () => {
        window.confirm = jest.fn(() => false);
        await start('List', '/list');
        await act(async () => go2('/a'));
        routes['/list'] = page('List', {}, { gate: new Promise(() => undefined) });
        let open!: () => void;
        routes['/b'] = page('List', {}, { gate: new Promise<void>((res) => { open = res; }) });
        await move(-1);
        await click('#link');
        await click('#type');
        open();
        await wait(50);
        expect([(window.confirm as jest.Mock).mock.calls.length, h1(), url()]).toEqual([1, 'edit 2 dirty', '/a']);
        await act(async () => setUrl('?tab=1')); // not taken for a page that is going away
        expect(url()).toBe('/a?tab=1');
    });

    it('asks about work started while the next page was loading', async () => {
        const confirm = jest.fn(() => false);
        window.confirm = confirm;
        await start('Edit', '/a');
        routes['/b'] = page('List', {}, { delay: 30 });
        await click('#link');
        await click('#type');
        await wait(60);
        expect([confirm.mock.calls.length, h1(), url()]).toEqual([1, 'edit 1 dirty', '/a']);
    });

    it('asks about work started while Back was loading', async () => {
        const confirm = jest.fn(() => false);
        window.confirm = confirm;
        await start('List', '/list');
        await act(async () => go2('/a'));
        let open!: () => void;
        routes['/list'] = page('List', { n: 9 }, { gate: new Promise<void>((res) => { open = res; }) });
        await move(-1);
        await click('#type');
        open();
        await wait();
        await wait(50); // the guard steps back to the page, then asks
        expect([confirm.mock.calls.length, h1(), url()]).toEqual([1, 'edit 2 dirty', '/a']);
        confirm.mockReturnValue(true);
        await move(-1);
        await wait(150);
        expect([h1(), url()]).toEqual([expect.stringContaining('list 9'), '/list']);
    });

    it('a refused Back also stops the navigation that was loading', async () => {
        const confirm = jest.fn(() => true);
        window.confirm = confirm;
        await start('List', '/list');
        await act(async () => go2('/a'));
        await click('#type');
        routes['/b'] = page('List', { n: 5 }, { delay: 80 });
        await click('#link');
        confirm.mockReturnValue(false);
        await move(-1);
        await wait(120);
        expect([h1(), url()]).toEqual(['edit 2 dirty', '/a']);
        confirm.mockReturnValue(true);
        await move(-1); // not swallowed by the earlier undo
        expect(url()).toBe('/list');
    });

    it('two Backs at once keep the page on its own URL, and agreeing repeats the first', async () => {
        let leave: (() => void) | undefined;
        ask = (l) => { leave = l; };
        await start('Bare', '/bare');
        await act(async () => go2('/b'));
        await act(async () => go2('/list'));
        await act(async () => go2('/a'));
        await click('#type');
        window.history.back();
        window.history.back();
        await wait(120);
        expect([h1(), url()]).toEqual(['edit 2 dirty', '/a']);
        await act(async () => leave!());
        await wait(40);
        expect(url()).toBe('/list');
    });

    it('several steps over an entry without a position end on the page\'s URL', async () => {
        window.confirm = jest.fn(() => false);
        await start('List', '/list');
        window.history.pushState(null, '', '/list?raw');
        await act(async () => go2('/a'));
        await click('#type');
        await move(-2);
        await wait(60);
        expect([h1(), url()]).toEqual(['edit 2 dirty', '/a']);
    });

    it('agreeing after the page added an entry still goes where Back pointed', async () => {
        let leave!: () => void;
        ask = (l) => { leave = l; };
        await start('List', '/list');
        await act(async () => go2('/a'));
        await click('#type');
        await move(-1);
        await wait(30);
        await act(async () => setUrl('/a?autosave=1'));
        await act(async () => leave());
        await wait(40);
        expect(url()).toBe('/list');
    });

    it('an answer for a page that is gone does nothing', async () => {
        let leave!: () => void;
        ask = (l) => { leave = l; };
        await start('Edit', '/a');
        await click('#type');
        await click('#link');
        const old = leave;
        await act(async () => { release(); go('/list'); });
        await act(async () => old());
        await wait();
        expect(url()).toBe('/list');
    });

    it('uses the browser\'s question for unloading, but not after the visitor agreed', async () => {
        await start('Edit', '/a');
        const unload = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; };
        expect(unload()).toBe(false);
        await click('#type');
        expect(unload()).toBe(true);
        window.confirm = () => true;
        routes['/b'] = { status: 409 };
        await click('#link');
        expect(adapter.assign).toHaveBeenCalledWith(window.location.origin + '/b');
        expect(unload()).toBe(false);
    });
});

describe('protocol', () => {
    it('sends the page a navigation starts from, and drops prefetches made from another page', async () => {
        await start('Edit', '/a');
        await act(async () => prefetch('/list'));
        await click('#link');
        await click('#home');
        expect(calls.map((c) => [c.url, c.headers['X-Kusto-React-From']])).toEqual([['/list', 'Edit %2Fa'], ['/b', 'Edit %2Fa'], ['/list', 'List %2Fb']]);
    });

    it('sends no query of the current page, and leaves redirects to the browser', async () => {
        await start('Edit', '/a?token=secret');
        window.history.replaceState(window.history.state, '', '/a');
        routes['/b'] = { opaque: true };
        await click('#link');
        expect(JSON.stringify(calls[0].headers)).not.toContain('secret');
        expect((fetch as jest.Mock).mock.calls[0][1].redirect).toBe('manual');
        expect(adapter.assign).toHaveBeenCalledWith(window.location.origin + '/b');
        expect(h1()).toContain('edit');
    });

    it('shows the page a 404 or 403 answers with', async () => {
        routes['/gone'] = page('Bare', {}, { status: 404 });
        await start('Edit', '/a');
        await act(async () => go('/gone'));
        expect([h1(), url(), adapter.assign.mock.calls.length]).toEqual(['bare', '/gone', 0]);
    });

    it('keeps props of a document-only page out of history.state', async () => {
        await start('Edit', '/a', { ephemeral: true, props: { n: 'SECRET' } });
        await act(async () => setUrl('?x=1'));
        await act(async () => go('#part'));
        for (let i = 0; i < 3; i++) {
            expect(JSON.stringify(window.history.state)).not.toContain('SECRET');
            if (i < 2) await move(-1);
        }
    });

    it('Back onto a client-only route of a document-only page loads that page', async () => {
        await start('Edit', '/a', { ephemeral: true });
        await act(async () => go('/a/step2'));
        await act(async () => go('/b'));
        await move(-1);
        expect(adapter.replace).toHaveBeenCalledWith(window.location.origin + '/a');
    });

    it('Back onto such a route after a reload asks the server for a document', async () => {
        await start('Edit', '/a', { ephemeral: true });
        await act(async () => go('/a/step2'));
        await act(async () => go('/b'));
        await act(async () => dispose!());
        document.body.innerHTML = '<div id="root"></div>'; // the tab is reloaded on /b
        const data: any = { page: 'Bare', props: {}, ssr: false, build: 'B', navigation: { prefetch: false, prefetchTtl: 1, anchors: false }, routes: ['/a', '/b'] };
        await act(async () => { dispose = await boot({ loaders: { Bare: async () => ({ default: Bare }) }, data, adapter }); });
        await move(-1);
        expect([url(), adapter.reload.mock.calls.length]).toEqual(['/a/step2', 1]);
    });

    it('Back onto an entry the app made, on a route only the page knows, keeps the page', async () => {
        await start('Bare', '/bare');
        window.history.pushState({ key: 'the app\'s own' }, '', '/bare/step2');
        await act(async () => go2('/b'));
        await move(-1);
        expect([url(), adapter.reload.mock.calls.length]).toEqual(['/bare/step2', 0]);
        expect(h1()).toContain('list 5');
    });

    it('loads components of compiled CommonJS modules', async () => {
        document.body.innerHTML = '<div id="root"></div>';
        const cjs = async () => ({ default: { __esModule: true, default: Bare } });
        const data: any = { page: 'Bare', props: {}, ssr: false, build: 'B', navigation: { prefetch: false, prefetchTtl: 1, anchors: false } };
        await act(async () => { dispose = await boot({ loaders: { Bare: cjs }, data, adapter, app: async () => ({ default: { __esModule: true, default: AppRoot } }) }); });
        expect(document.querySelector('#app > h1')).not.toBeNull();
    });

    it('matches path patterns exactly', () => {
        const match = (pattern: string, ...urls: string[]) => urls.map((u) => compileRoutes([pattern]).some((re) => re.test(u)));
        expect(match('/b/:id.jpg', '/b/7.jpg', '/b/7')).toEqual([true, false]);
        expect(match('/u/:id(\\d+)', '/u/12', '/u/logout')).toEqual([true, false]);
        expect(match('/f{/:id}', '/f', '/f/1', '/f/1/2')).toEqual([true, true, false]);
        expect(match('/f/:id?', '/f', '/f/1')).toEqual([true, true]);
        expect(match('/:a-:b', '/x-y', '/xy')).toEqual([true, false]);
        expect(match('/u/:id([)', '/u/1')).toEqual([false]);
        expect(match('/u/:id([0-9a-f]{24})', '/u/65a1b2c3d4e5f60718293a4b', '/u/1')).toEqual([true, false]);
        expect(match('/u/:l(en|(?:fr|de))', '/u/en', '/u/de', '/u/it')).toEqual([true, true, false]);
        expect(match('/u/:id*', '/u/1', '/u/1/2', '/u')).toEqual([true, true, false]);
        expect(match('/u/:id+', '/u/1', '/u')).toEqual([true, false]);
        expect(match('{/:lang}/about', '/about', '/ko/about', '/a/b/about')).toEqual([true, true, false]);
        expect(match('/f/*path', '/f/a/b', '/f')).toEqual([true, false]);
        expect(match('/f/*', '/f/a/b', '/f', '/fx')).toEqual([true, true, false]);
        expect(match('/[id]/[...rest]', '/a', '/a/b/c', '/')).toEqual([true, true, false]);
        expect(match('/', '/', '/x')).toEqual([true, false]);
        expect(match('/한글/:id', new URL('/한글/1', 'http://x').pathname)).toEqual([true]);
        const started = Date.now();
        match('/:a-:b/:c+/*x', '/' + 'a-'.repeat(2000));
        expect(Date.now() - started).toBeLessThan(500);
    });
});
