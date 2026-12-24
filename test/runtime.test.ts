/**
 * @jest-environment jsdom
 */
import * as React from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { compileRoutes, boot } from '../src/runtime';
import type { PageLoaders } from '../src/runtime';
import { useKustoNavigation, prefetch, clearPrefetch } from '../src/client';
import type { BootData } from '../src/constants';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const act: (fn: () => unknown) => Promise<void> = (React as any).act;

/* ---------------------------------- pages ---------------------------------- */

function NavState() {
    const nav = useKustoNavigation();
    return React.createElement('span', { id: 'nav' }, nav.state + (nav.location ? ':' + nav.location.pathname : ''));
}

function Home(props: { msg?: string }) {
    const navigate = useNavigate();
    return React.createElement(
        'div',
        null,
        React.createElement('h1', { id: 'h' }, 'Home ' + (props.msg ?? '')),
        React.createElement(NavState),
        React.createElement(Link, { id: 'to-about', to: '/about' }, 'About'),
        React.createElement(Link, { id: 'to-user', to: '/users/2?x=1' }, 'User'),
        React.createElement(Link, { id: 'to-plain', to: '/plain' }, 'Plain'),
        React.createElement(Link, { id: 'to-sub', to: '/sub' }, 'Sub'),
        React.createElement(Link, { id: 'to-hash', to: '#section' }, 'Hash'),
        React.createElement('a', { id: 'raw-about', href: '/about' }, 'raw'),
        React.createElement('a', { id: 'raw-new-tab', href: '/about', target: '_blank' }, 'raw'),
        React.createElement('button', {
            id: 'evil',
            onClick: () => {
                try {
                    navigate('//evil.example/x');
                } catch (error) {
                    (window as any).__navError = error; // react-router 7.18+ refuses this itself
                }
            },
        }, 'evil'),
        React.createElement('button', { id: 'go', onClick: () => navigate((window as any).__to) }, 'go'),
        React.createElement('div', { id: 'section' }, 'section'),
    );
}
function About() {
    return React.createElement('div', null, React.createElement('h1', { id: 'h' }, 'About'), React.createElement(NavState), React.createElement(Link, { id: 'to-home', to: '/' }, 'Home'));
}
function User(props: { id: string }) {
    return React.createElement('div', null, React.createElement('h1', { id: 'h' }, 'User ' + props.id), React.createElement(Link, { id: 'to-user3', to: '/users/3' }, 'u3'));
}
function Crash(): React.ReactElement {
    throw new Error('page crashed');
}
function Folders(props: { n?: number }) {
    const [folder, setFolder] = React.useState('all');
    return React.createElement(
        'div',
        null,
        React.createElement('h1', { id: 'h' }, 'Folders ' + folder + ' ' + (props.n ?? 0)),
        React.createElement('button', { id: 'open', onClick: () => { window.history.pushState({ mine: 1 }, '', '/folders?folder=7'); setFolder('7'); } }, 'open'),
        React.createElement('a', { id: 'menu', href: '/folders' }, 'menu'),
        React.createElement('a', { id: 'frag', href: '#part' }, 'part'),
    );
}
const loaders: PageLoaders = {
    Crash: async () => ({ default: Crash }),
    Folders: async () => ({ default: Folders }),
    Home: async () => ({ default: Home }),
    About: async () => ({ default: About }),
    User: async () => ({ default: User }),
};

/* ------------------------------- fake server ------------------------------- */

type Reply = { status?: number; type?: string; body?: unknown; redirected?: boolean; delay?: number };
let routes: Record<string, Reply | ((url: string) => Reply)>;
let fetchCalls: { url: string; headers: Record<string, string>; signal?: AbortSignal }[];

function page(pageKey: string, props: Record<string, unknown> = {}, title = pageKey + ' page', extra: Record<string, unknown> = {}): Reply {
    return { body: { __kusto: 1, build: 'B1', page: pageKey, props, title, ...extra } };
}

function installFetch(): void {
    (globalThis as any).fetch = jest.fn((absUrl: string, init: any) => {
        // The runtime only ever requests absolute same-origin URLs (never a bare path).
        expect(absUrl.startsWith(window.location.origin + '/')).toBe(true);
        const url = absUrl.slice(window.location.origin.length);
        fetchCalls.push({ url, headers: init?.headers ?? {}, signal: init?.signal });
        const path = url.split('?')[0];
        const route = routes[url] ?? routes[path];
        const reply: Reply = typeof route === 'function' ? route(url) : route ?? { status: 404, type: 'text/html', body: 'nope' };
        return new Promise((resolve, reject) => {
            const signal: AbortSignal | undefined = init?.signal;
            const respond = () => {
                if (signal?.aborted) {
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                    return;
                }
                const status = reply.status ?? 200;
                const type = reply.type ?? 'application/json; charset=utf-8';
                resolve({
                    status,
                    ok: status >= 200 && status < 300,
                    redirected: !!reply.redirected,
                    url,
                    headers: { get: (h: string) => (h.toLowerCase() === 'content-type' ? type : null) },
                    json: async () => (typeof reply.body === 'string' ? JSON.parse(reply.body) : reply.body),
                });
            };
            if (reply.delay) {
                const t = setTimeout(respond, reply.delay);
                signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    respond();
                });
            } else respond();
        });
    });
}

/* --------------------------------- harness --------------------------------- */

const settle = async (ms = 0) => {
    await act(async () => {
        await new Promise((r) => setTimeout(r, ms));
    });
    await act(async () => {
        for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 1)); // a busy machine needs several turns
    });
};
const abs = (p: string) => window.location.origin + p;
const text = (sel: string) => document.querySelector(sel)?.textContent ?? null;
const click = async (sel: string, init: MouseEventInit = {}) => {
    const el = document.querySelector(sel) as HTMLElement;
    await act(async () => {
        el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init }));
    });
};

let adapter: { assign: jest.Mock; replace: jest.Mock; reload: jest.Mock };
let dispose: (() => void) | null = null;

async function start(dataOverrides: Partial<BootData> = {}, url = '/'): Promise<void> {
    window.history.replaceState(null, '', url);
    document.title = 'Home page';
    document.body.innerHTML = '<div id="root"></div>';
    adapter = { assign: jest.fn(), replace: jest.fn(), reload: jest.fn() };
    const data: BootData = {
        page: 'Home',
        props: { msg: 'hi' },
        ssr: false,
        build: 'B1',
        navigation: { prefetch: true, prefetchTtl: 30_000, anchors: false },
        routes: ['/', '/about', '/users/:id', '/plain-page-never'],
        ...dataOverrides,
    };
    await act(async () => {
        dispose = await boot({ loaders, data, adapter });
    });
    await settle();
}

beforeEach(() => {
    fetchCalls = [];
    routes = {
        '/': page('Home', { msg: 'back' }, 'Home page'),
        '/about': page('About'),
        '/users/2': (url) => page('User', { id: url.includes('x=1') ? '2x' : '2' }),
        '/users/3': page('User', { id: '3' }),
        '/plain': { type: 'text/html', body: '<h1>plain</h1>' },
    };
    installFetch();
    window.scrollTo = jest.fn() as any;
    Element.prototype.scrollIntoView = jest.fn();
});

afterEach(async () => {
    await act(async () => {
        dispose?.();
    });
    dispose = null;
    jest.restoreAllMocks();
});

/* ---------------------------------- tests ---------------------------------- */

describe('runtime: boot', () => {
    it('mounts the page from the boot data and records it on the history entry', async () => {
        await start();
        expect(text('#h')).toBe('Home hi');
        expect(window.history.state.kusto).toEqual({ page: 'Home', props: { msg: 'hi' }, title: 'Home page', css: [] });
        expect(typeof window.history.state.key).toBe('string');
        expect((window as any).__KUSTO_PAGE__).toBe('Home');
    });

    it('reads the boot data from the JSON block when none is passed', async () => {
        window.history.replaceState(null, '', '/');
        document.body.innerHTML =
            '<div id="root"></div><script id="__KUSTO_DATA__" type="application/json">' +
            JSON.stringify({ page: 'About', props: {}, ssr: false, build: 'B1', navigation: { prefetch: false, prefetchTtl: 0, anchors: false } }) +
            '</script>';
        await act(async () => {
            dispose = await boot({ loaders, adapter: { assign: jest.fn(), replace: jest.fn(), reload: jest.fn() } });
        });
        expect(text('#h')).toBe('About');
    });

    it('shows a clear message for a page that is not in the bundle', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await start({ page: 'Missing' });
        expect(text('#root')).toContain('page "Missing" was not found');
    });

    it('hydrates server-rendered markup without replacing it', async () => {
        window.history.replaceState(null, '', '/about');
        // Server markup from the installed react-router (its <Link> output differs by version).
        const { renderToString } = require('react-dom/server');
        const rr = require('react-router-dom');
        const StaticRouter = rr.StaticRouter ?? require('react-router-dom/server').StaticRouter;
        document.body.innerHTML =
            '<div id="root">' + renderToString(React.createElement(StaticRouter, { location: '/about' }, React.createElement(About))) + '</div>';
        const h1 = document.querySelector('#h');
        const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await act(async () => {
            dispose = await boot({
                loaders,
                data: { page: 'About', props: {}, ssr: true, build: 'B1', navigation: { prefetch: false, prefetchTtl: 0, anchors: false } },
                adapter: { assign: jest.fn(), replace: jest.fn(), reload: jest.fn() },
            });
        });
        expect(document.querySelector('#h')).toBe(h1); // same node: hydrated, not re-rendered
        expect(errors).not.toHaveBeenCalled();
    });
});

describe('runtime: client-side navigation', () => {
    it('loads the next page with the navigation header, then swaps it in and pushes the URL', async () => {
        await start();
        await click('#to-about');
        await settle();
        expect(fetchCalls[0].url).toBe('/about');
        expect(fetchCalls[0].headers['X-Kusto-React-Nav']).toBe('1');
        expect(text('#h')).toBe('About');
        expect(window.location.pathname).toBe('/about');
        expect(document.title).toBe('About page');
        expect(window.history.state.kusto.page).toBe('About');
        expect(adapter.assign).not.toHaveBeenCalled();
        expect(window.scrollTo).toHaveBeenCalledWith(0, 0);
        expect(document.getElementById('__kusto_announcer')?.textContent).toBe('About page');
    });

    it('passes the query string through and re-renders the same page with new props', async () => {
        await start();
        await click('#to-user');
        await settle();
        expect(text('#h')).toBe('User 2x');
        await click('#to-user3');
        await settle();
        expect(text('#h')).toBe('User 3');
        expect(window.location.pathname).toBe('/users/3');
    });

    it('does not push the URL until the page has loaded, and reports loading meanwhile', async () => {
        routes['/about'] = { ...page('About'), delay: 400 };
        await start();
        await click('#to-about');
        expect(window.location.pathname).toBe('/');
        expect(text('#nav')).toBe('loading:/about');
        await settle(450);
        expect(text('#h')).toBe('About');
        expect(text('#nav')).toBe('idle');
    });

    it('a plain Express route (non-JSON) gets a real browser navigation and nothing is pushed', async () => {
        await start();
        const before = window.history.length;
        await click('#to-plain');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/plain'));
        expect(window.location.pathname).toBe('/');
        expect(window.history.length).toBe(before);
    });

    it('a redirect is left to the browser (assign the original URL, never res.url)', async () => {
        routes['/about'] = { ...page('Login'), redirected: true };
        await start();
        await click('#to-about');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/about'));
    });

    it('a response from another build (a new deploy) loads the page for real', async () => {
        routes['/about'] = { body: { __kusto: 1, build: 'B2', page: 'About', props: {}, title: 'About' } };
        await start();
        await click('#to-about');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/about'));
        expect(text('#h')).toBe('Home hi');
    });

    it('a page that is not in this bundle loads for real', async () => {
        routes['/about'] = page('Unknown');
        await start();
        await click('#to-about');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/about'));
    });

    it('a network error loads the page for real', async () => {
        routes['/about'] = () => {
            throw new TypeError('Failed to fetch');
        };
        (globalThis as any).fetch = jest.fn(() => Promise.reject(new TypeError('Failed to fetch')));
        await start();
        await click('#to-about');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/about'));
    });

    it('a 404 from a router navigation is a client-only route: URL changes, page stays', async () => {
        await start();
        await click('#to-sub');
        await settle();
        expect(window.location.pathname).toBe('/sub');
        expect(text('#h')).toBe('Home hi');
        expect(adapter.assign).not.toHaveBeenCalled();
    });

    it('a hash-only link does not fetch and scrolls to the target', async () => {
        await start();
        await click('#to-hash');
        await settle();
        expect(fetchCalls).toHaveLength(0);
        expect(window.location.hash).toBe('#section');
        expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    });

    it('the latest navigation wins; the superseded request is aborted', async () => {
        routes['/about'] = { ...page('About'), delay: 100 };
        await start();
        await click('#to-about');
        await click('#to-user');
        await settle(150);
        expect(text('#h')).toBe('User 2x');
        expect(window.location.pathname).toBe('/users/2');
        expect(fetchCalls[0].signal?.aborted).toBe(true);
    });

    it('refuses to navigate to another origin (no open redirect)', async () => {
        const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
        await start();
        await click('#evil');
        await settle();
        // Depending on the react-router version, '//evil.example/x' is refused by the router (7.18+),
        // normalized to the same-origin path '/evil.example/x' (6.30.5+), or refused by the runtime's
        // own guard (older). Whatever happens, nothing may leave this origin.
        const sameOrigin = (u: string) => new URL(u, window.location.href).origin === window.location.origin;
        for (const c of (globalThis as any).fetch.mock.calls) expect(sameOrigin(String(c[0]))).toBe(true);
        for (const c of [...adapter.assign.mock.calls, ...adapter.replace.mock.calls]) expect(sameOrigin(String(c[0]))).toBe(true);
        expect(window.location.origin).toBe('http://localhost');
        const byRouter = /External navigation is not allowed/.test(String((window as any).__navError?.message));
        const byRuntime = errors.mock.calls.some((c) => String(c[0]).includes('Refused client-side navigation'));
        const normalized = fetchCalls.every((c) => c.url === '/evil.example/x');
        expect(byRouter || byRuntime || (fetchCalls.length > 0 && normalized)).toBe(true);
        delete (window as any).__navError;
    });

    it('loads the page CSS before showing the page', async () => {
        routes['/about'] = page('About', {}, 'About page', { css: ['/r/chunks/About-AAAAAAAA.css'] });
        await start();
        await click('#to-about');
        await settle();
        const link = document.querySelector('link[href$="/r/chunks/About-AAAAAAAA.css"]') as HTMLLinkElement;
        expect(link).not.toBeNull();
        expect(text('#h')).toBe('Home hi'); // still waiting for the stylesheet
        await act(async () => {
            link.dispatchEvent(new Event('load'));
        });
        await settle();
        expect(text('#h')).toBe('About');
    });
});

describe('runtime: back / forward', () => {
    it('restores the previous page on Back by loading it again', async () => {
        await start();
        await click('#to-about');
        await settle();
        await act(async () => {
            window.history.back();
        });
        await settle(20);
        expect(window.location.pathname).toBe('/');
        expect(text('#h')).toBe('Home back');
        expect(document.title).toBe('Home page');
    });

    it('Back onto a client-only route restores the page that entry showed', async () => {
        await start();
        await click('#to-sub'); // client-only: Home stays
        await settle();
        await click('#to-user');
        await settle();
        expect(text('#h')).toBe('User 2x');
        await act(async () => {
            window.history.back();
        });
        await settle(20);
        expect(window.location.pathname).toBe('/sub');
        expect(text('#h')).toBe('Home hi');
    });

    it('reloads when Back lands on something that is no longer a page', async () => {
        await start();
        await click('#to-about');
        await settle();
        routes['/'] = { type: 'text/html', body: 'now plain' };
        await act(async () => {
            window.history.back();
        });
        await settle(20);
        expect(adapter.reload).toHaveBeenCalled();
    });
});

describe('runtime: prefetch', () => {
    it('prefetches on hover, and the click uses the prefetched page (one request)', async () => {
        await start();
        await act(async () => {
            document.querySelector('#to-about')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        });
        await settle(100);
        expect(fetchCalls.map((c) => c.url)).toEqual(['/about']);
        await click('#to-about');
        await settle();
        expect(text('#h')).toBe('About');
        expect(fetchCalls).toHaveLength(1);
    });

    it('prefetch() from the client module warms a page; links opted out are skipped', async () => {
        await start();
        await act(async () => {
            prefetch('/users/3');
            prefetch('https://other.example/x');
        });
        await settle();
        expect(fetchCalls.map((c) => c.url)).toEqual(['/users/3']);

        const a = document.querySelector('#to-about')!;
        a.setAttribute('data-kusto-prefetch', 'false');
        await act(async () => {
            a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        });
        await settle(100);
        expect(fetchCalls).toHaveLength(1);
    });

    it('does not prefetch when disabled', async () => {
        await start({ navigation: { prefetch: false, prefetchTtl: 30_000, anchors: false } });
        await act(async () => {
            document.querySelector('#to-about')!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        });
        await settle(100);
        expect(fetchCalls).toHaveLength(0);
    });

    it('an expired prefetch is not used', async () => {
        await start({ navigation: { prefetch: true, prefetchTtl: 0, anchors: false } });
        await act(async () => {
            prefetch('/about');
        });
        await settle(5);
        await click('#to-about');
        await settle();
        expect(fetchCalls).toHaveLength(2);
        expect(text('#h')).toBe('About');
    });
});

describe('runtime: plain <a href> interception (navigation.anchors)', () => {
    it('is off by default', async () => {
        await start();
        await click('#raw-about');
        await settle();
        expect(fetchCalls).toHaveLength(0);
    });

    it('navigates client-side for same-tab links when on; new-tab and modified clicks are left alone', async () => {
        await start({ navigation: { prefetch: false, prefetchTtl: 0, anchors: true } });
        await click('#raw-new-tab');
        await click('#raw-about', { ctrlKey: true });
        await settle();
        expect(fetchCalls).toHaveLength(0);
        await click('#raw-about');
        await settle();
        expect(text('#h')).toBe('About');
    });

    it('a 404 for an intercepted anchor is a real navigation (the server 404 page)', async () => {
        await start({ navigation: { prefetch: false, prefetchTtl: 0, anchors: true } });
        document.querySelector('#raw-about')!.setAttribute('href', '/users/999');
        await click('#raw-about');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/users/999'));
    });

    it('leaves links that are not GET_REACT routes to the browser (no request, no double hit)', async () => {
        await start({ navigation: { prefetch: true, prefetchTtl: 30_000, anchors: true } });
        const a = document.querySelector('#raw-about')!;
        a.setAttribute('href', '/logout');
        const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
        await act(async () => {
            a.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
            a.dispatchEvent(ev);
        });
        await settle(100);
        expect(fetchCalls).toHaveLength(0);
        expect(ev.defaultPrevented).toBe(false);
    });
});

describe('runtime: review regressions', () => {
    it('a same-origin path that normalizes to "//host" never leaves the site (no open redirect)', async () => {
        await start();
        // new URL('/.//evil.example/x', origin).pathname === '//evil.example/x': same origin, but a
        // protocol-relative URL if it were ever used as a bare path.
        (window as any).__to = '/.//evil.example/x';
        await click('#go');
        await settle();
        await act(async () => {
            prefetch('/.//evil.example/y'); // prefetch() takes the path as given (no router normalization)
        });
        await settle();
        const fetched = (globalThis as any).fetch.mock.calls.map((c: unknown[]) => String(c[0]));
        expect(fetched).toContain(window.location.origin + '//evil.example/y');
        expect(fetched.length).toBe(2);
        for (const u of [...fetched, ...adapter.assign.mock.calls.map((c) => String(c[0]))]) {
            expect(new URL(u, window.location.href).origin).toBe(window.location.origin);
        }
    });

    it('a plain #fragment entry (no runtime state) does not scroll to the top on popstate', async () => {
        await start();
        (window.scrollTo as jest.Mock).mockClear();
        await act(async () => {
            window.history.pushState(null, '', '/#section');
            window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
        });
        await settle();
        expect(window.scrollTo).not.toHaveBeenCalled();
    });

    it('navigating to the URL already shown replaces the entry instead of pushing a duplicate', async () => {
        await start({ navigation: { prefetch: false, prefetchTtl: 0, anchors: true } });
        const before = window.history.length;
        document.querySelector('#raw-about')!.setAttribute('href', '/');
        await click('#raw-about');
        await settle();
        expect(window.history.length).toBe(before);
    });

    it('page CSS loaded by a prefetch stays switched off until that page is shown, then the old page CSS goes off', async () => {
        routes['/about'] = page('About', {}, 'About page', { css: ['/assets/about.css'] });
        await start({ css: ['/assets/home.css'] });
        // jsdom does not load stylesheets: fire load for every link the runtime adds.
        const fireLoads = () =>
            document.querySelectorAll('link[rel="stylesheet"]').forEach((l) => l.dispatchEvent(new Event('load')));
        await act(async () => {
            prefetch('/about');
            await Promise.resolve();
            fireLoads();
        });
        await settle();
        const about = () => document.querySelector<HTMLLinkElement>('link[href$="/assets/about.css"]')!;
        expect(about().media).toBe('not all');
        await click('#to-about');
        await act(async () => fireLoads());
        await settle();
        expect(text('#h')).toBe('About');
        expect(about().hasAttribute('media')).toBe(false);
    });
});

describe('runtime: 0.10 regressions', () => {
    beforeEach(() => window.sessionStorage.clear());
    const quiet = () => jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const anchorsOn = { navigation: { prefetch: true, prefetchTtl: 5_000, anchors: true } };
    const folders = { ...anchorsOn, page: 'Folders', props: {}, routes: ['/', '/about', '/folders', '/users/:id'] };

    it('a page that throws after a navigation loads its document, and the app stays alive', async () => {
        const spy = quiet();
        routes['/about'] = page('Crash');
        routes['/'] = page('Home', { msg: 'back' });
        await start();
        await click('#to-about');
        await settle();
        expect(adapter.reload).toHaveBeenCalledTimes(1);
        // The router survived the crash: Back still shows the previous page.
        await act(async () => window.history.back());
        await settle(50);
        expect(text('#h')).toBe('Home back');
        spy.mockRestore();
    });

    it('a page that throws in its own document is not reloaded (no loop)', async () => {
        const spy = quiet();
        await start({ page: 'Crash' });
        expect(adapter.reload).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    it('a link to the page URL works after the page changed the URL itself, and keeps its entry', async () => {
        routes['/folders'] = page('Folders', { n: 1 });
        await start(folders, '/folders');
        await click('#open');
        expect(text('#h')).toBe('Folders 7 0');
        const before = window.history.length;
        await click('#menu');
        await settle();
        expect(fetchCalls.map((c) => c.url)).toEqual(['/folders']);
        expect(text('#h')).toBe('Folders all 1'); // starts over, with fresh props
        expect(window.location.search).toBe('');
        expect(window.history.length).toBe(before + 1);
    });

    it('leaves #fragment links of the same page to the browser when anchors are on', async () => {
        await start(folders, '/folders');
        const el = document.querySelector('#frag') as HTMLElement;
        let prevented = true;
        const probe = (e: Event) => { prevented = e.defaultPrevented; e.preventDefault(); };
        window.addEventListener('click', probe);
        await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 })); });
        window.removeEventListener('click', probe);
        expect(prevented).toBe(false);
        // The entry the browser makes is adopted: Back can restore its page and scroll position.
        window.history.pushState(null, '', '/folders#part');
        await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: null })); });
        expect(window.history.state).toEqual({ key: expect.any(String), visit: expect.any(String), own: false, idx: 1, at: '/folders' }); // props stay out of history.state
    });

    it('leaves a page\'s own string state alone', async () => {
        await start(folders, '/folders');
        window.history.pushState('modal', '', '/folders');
        await act(async () => { window.dispatchEvent(new PopStateEvent('popstate', { state: 'modal' })); });
        expect(window.history.state).toBe('modal');
    });

    it('does not reload forever: once per path, never for a page the document itself showed', async () => {
        const spy = quiet();
        routes['/about'] = page('Crash');
        await start();
        await click('#to-about');
        await settle();
        expect(adapter.reload).toHaveBeenCalledTimes(1);
        // The document loaded again, and the page crashes again after navigating itself.
        dispose?.();
        await start({ page: 'Crash' }, '/about');
        await act(async () => { window.history.pushState(null, '', '/about#x'); window.dispatchEvent(new PopStateEvent('popstate', { state: null })); });
        await settle();
        expect(adapter.reload.mock.calls.length).toBeLessThanOrEqual(1);
        spy.mockRestore();
    });

    it('a 404 for a URL that a GET_REACT route owns loads the document', async () => {
        routes['/users/2'] = { status: 404, type: 'text/html', body: 'gone' };
        await start();
        await click('#to-user');
        await settle();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/users/2?x=1'));
        expect(window.location.pathname).toBe('/');
        expect(text('#nav')).toBe('idle');
    });

    it('a fast click runs the target page once: the hover timer does not fire after it', async () => {
        routes['/about'] = page('About');
        await start();
        const link = document.querySelector('#to-about')!;
        await act(async () => { link.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
        await click('#to-about');
        await settle(100);
        expect(fetchCalls.map((c) => c.url)).toEqual(['/about']);
    });

    it('touch: a scroll never prefetches, a press does', async () => {
        routes['/about'] = page('About');
        await start();
        const fire = (type: string) => document.querySelector('#to-about')!.dispatchEvent(new Event(type, { bubbles: true }));
        fire('touchstart');
        fire('touchmove');
        await settle(110);
        expect(fetchCalls).toHaveLength(0);
        fire('touchstart');
        await settle(110);
        expect(fetchCalls).toHaveLength(1);
    });

    it('clearPrefetch() drops prefetched pages; routes with prefetch: false are never prefetched', async () => {
        routes['/about'] = page('About');
        await start({ noPrefetch: ['/users/:id'] });
        prefetch('/users/3');
        expect(fetchCalls).toHaveLength(0);
        prefetch('/about');
        await settle();
        clearPrefetch('/about');
        await click('#to-about');
        await settle();
        expect(fetchCalls.map((c) => c.url)).toEqual(['/about', '/about']);
    });

    it('boot data comes from the shell only, never from an element inside the page HTML', async () => {
        const fake = '<div id="__KUSTO_DATA__">{"page":"User","props":{"id":"evil"}}</div><script id="__KUSTO_DATA__" type="application/json">{"page":"User","props":{"id":"evil"}}</script>';
        const real = { page: 'Home', props: { msg: 'real' }, ssr: false, build: 'B1', navigation: { prefetch: false, prefetchTtl: 0, anchors: false } };
        document.body.innerHTML = `<div id="root">${fake}</div><script id="__KUSTO_DATA__" type="application/json">${JSON.stringify(real)}</script>`;
        await act(async () => { dispose = await boot({ loaders }); });
        await settle();
        expect(text('#h')).toBe('Home real');
    });

    it('falls back to a document load when the browser refuses the history entry', async () => {
        const spy = quiet();
        routes['/about'] = page('About');
        await start();
        const push = jest.spyOn(window.history, 'pushState').mockImplementation(() => { throw new Error('quota'); });
        await click('#to-about');
        await settle();
        push.mockRestore();
        spy.mockRestore();
        expect(adapter.assign).toHaveBeenCalledWith(abs('/about'));
        expect(document.title).toBe('Home page');
    });
});

describe('compileRoutes', () => {
    it('matches Express-style and file-route patterns, nothing else', () => {
        const res = compileRoutes(['/', '/users/:id', '/posts/:slug?', '/docs/*', '/shop/[cat]/[...rest]', 'bad' as any, 3 as any]);
        const hit = (p: string) => res.some((r) => r.test(p));
        expect(hit('/')).toBe(true);
        expect(hit('/users/42')).toBe(true);
        expect(hit('/users/42/edit')).toBe(false);
        expect(hit('/posts')).toBe(true);
        expect(hit('/posts/hello')).toBe(true);
        expect(hit('/docs/a/b')).toBe(true);
        expect(hit('/shop/shoes/a/b')).toBe(true);
        expect(hit('/logout')).toBe(false);
    });

    it('matches the Express 5 named wildcard the core makes from a `..[^name]` folder', () => {
        const [re] = compileRoutes(['/docs/*rest']);
        expect(re.test('/docs/a')).toBe(true);
        expect(re.test('/docs/a/b')).toBe(true);
        expect(re.test('/docs')).toBe(false); // like Express: at least one segment
        expect(re.test('/logout')).toBe(false);
    });
});
