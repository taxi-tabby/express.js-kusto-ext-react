import { renderShell, toSerializableProps } from '../src/shell';

/** Parse the boot data block out of a rendered shell. */
function bootData(html: string): any {
    const m = html.match(/<script id="__KUSTO_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
    if (!m) throw new Error('no boot data block');
    return JSON.parse(m[1]);
}

describe('renderShell', () => {
    it('embeds the page name, props and title as boot data, and loads the client as a module script', () => {
        const html = renderShell({
            page: 'Home',
            props: { name: 'kusto' },
            clientSrc: '/__kusto_react/client-AB12CD34.js',
            title: 'My App',
            build: 'B1',
        });
        expect(html).toContain('<!DOCTYPE html>');
        expect(html).toContain('<title>My App</title>');
        expect(bootData(html)).toEqual({
            page: 'Home',
            props: { name: 'kusto' },
            ssr: false,
            build: 'B1',
            navigation: { prefetch: true, prefetchTtl: 5_000, anchors: false },
        });
        expect(html).toContain('<script type="module" src="/__kusto_react/client-AB12CD34.js"></script>');
        expect(html).toContain('<div id="root"></div>');
    });

    it('runs no inline script (CSP: works under script-src \'self\')', () => {
        const html = renderShell({ page: 'Home', props: { a: 1 }, clientSrc: '/c.js', title: 'T' });
        const scripts = html.match(/<script\b[^>]*>/g) ?? [];
        for (const tag of scripts) {
            expect(tag.includes('src=') || tag.includes('type="application/json"')).toBe(true);
        }
        expect(html).not.toContain('window.__KUSTO');
    });

    it('puts the nonce on the module script and modulepreloads, escaped', () => {
        const html = renderShell({ page: 'X', clientSrc: '/c.js', title: 'T', nonce: 'n"1', preload: ['/a.js'] });
        expect(html).toContain('<script type="module" src="/c.js" nonce="n&quot;1"></script>');
        expect(html).toContain('<link rel="modulepreload" href="/a.js" nonce="n&quot;1" />');
    });

    it('omits the module script when there is no client build', () => {
        const html = renderShell({ page: 'X', title: 'T' });
        expect(html).not.toContain('type="module"');
        expect(bootData(html).page).toBe('X');
    });

    it('injects stylesheet links (one or many) before the user head', () => {
        const html = renderShell({
            page: 'Home',
            clientSrc: '/c.js',
            title: 'T',
            cssSrc: ['/s1.css', '/s2.css'],
            head: '<meta name="custom" />',
        });
        expect(html).toContain('<link rel="stylesheet" href="/s1.css" />');
        expect(html).toContain('<link rel="stylesheet" href="/s2.css" />');
        // stylesheets must come before the user-provided head so head can override
        expect(html.indexOf('/s2.css')).toBeLessThan(html.indexOf('<meta name="custom" />'));
        expect(renderShell({ page: 'Home', clientSrc: '/c.js', title: 'T', cssSrc: '/one.css' })).toContain('href="/one.css"');
    });

    it('omits stylesheet links when cssSrc is not set', () => {
        const html = renderShell({ page: 'Home', clientSrc: '/c.js', title: 'T' });
        expect(html).not.toContain('rel="stylesheet"');
    });

    it('escapes asset URLs and lang (no attribute injection)', () => {
        const html = renderShell({ page: 'X', clientSrc: '"/><script>x</script>', title: 'T', cssSrc: '"/><b>', preload: ['"><i>'], lang: '"><u>' });
        expect(html).not.toContain('<script>x</script>');
        expect(html).not.toContain('"/><b>');
        expect(html).not.toContain('"><i>');
        expect(html).not.toContain('"><u>');
        expect(html).toContain('&quot;');
    });

    it('sets <html lang>, defaulting to en', () => {
        expect(renderShell({ page: 'X', title: 'T' })).toContain('<html lang="en">');
        expect(renderShell({ page: 'X', title: 'T', lang: 'ko' })).toContain('<html lang="ko">');
    });

    it('escapes the title (no raw HTML injection)', () => {
        const html = renderShell({ page: 'X', clientSrc: '/c.js', title: '<script>alert(1)</script>' });
        expect(html).not.toContain('<title><script>alert(1)</script></title>');
        expect(html).toContain('&lt;script&gt;');
    });

    it('escapes < > & and line separators inside the boot data so it cannot break out of its <script>', () => {
        const html = renderShell({ page: 'X', props: { html: '</script><b>', amp: 'a&b', ls: 'a\u2028b' }, clientSrc: '/c.js', title: 'T' });
        expect(html).not.toContain('</script><b>');
        expect(html).toContain('\\u003c');
        expect(html).toContain('\\u2028');
        // ...and it still round-trips to the original values.
        expect(bootData(html).props).toEqual({ html: '</script><b>', amp: 'a&b', ls: 'a\u2028b' });
    });

    it('leaves #root empty and sets ssr=false when ssrHtml is absent (CSR)', () => {
        const html = renderShell({ page: 'Home', clientSrc: '/c.js', title: 'T' });
        expect(html).toContain('<div id="root"></div>');
        expect(bootData(html).ssr).toBe(false);
    });

    it('injects pre-rendered markup into #root and sets ssr=true when ssrHtml is set (SSR)', () => {
        const html = renderShell({
            page: 'Home',
            props: { name: 'kusto' },
            clientSrc: '/c.js',
            title: 'T',
            ssrHtml: '<div class="home">Hello kusto</div>',
        });
        expect(html).toContain('<div id="root"><div class="home">Hello kusto</div></div>');
        expect(bootData(html).ssr).toBe(true);
        // The client bundle still loads so the markup can hydrate.
        expect(html).toContain('<script type="module" src="/c.js"></script>');
    });

    it('does not escape ssrHtml (it is already valid HTML from renderToString)', () => {
        const html = renderShell({ page: 'X', clientSrc: '/c.js', title: 'T', ssrHtml: '<span>a&b</span>' });
        expect(html).toContain('<div id="root"><span>a&b</span></div>');
    });

    it('passes navigation settings and the dev event stream through the boot data', () => {
        const html = renderShell({
            page: 'X',
            title: 'T',
            navigation: { prefetch: false, prefetchTtl: 5, anchors: true },
            devEvents: '/r/__kusto_dev/events',
        });
        expect(bootData(html).navigation).toEqual({ prefetch: false, prefetchTtl: 5, anchors: true });
        expect(bootData(html).dev).toEqual({ events: '/r/__kusto_dev/events' });
        expect(bootData(renderShell({ page: 'X', title: 'T' })).dev).toBeUndefined();
    });
});

describe('toSerializableProps', () => {
    it('round-trips props through JSON so the server renders from the same data the client hydrates from', () => {
        const out = toSerializableProps({ when: new Date(0), n: 1, s: 'x' });
        // Date is not JSON-round-trip-safe; the client receives the ISO string, so the server must too.
        expect(out.when).toBe('1970-01-01T00:00:00.000Z');
        expect(out.n).toBe(1);
        expect(out.s).toBe('x');
    });

    it('drops undefined keys (matching JSON.stringify behavior)', () => {
        expect(toSerializableProps({ a: undefined, b: 2 })).toEqual({ b: 2 });
    });

    it('returns the original object unchanged when props are not JSON-serializable', () => {
        const notSerializable = { v: BigInt(1) } as unknown as Record<string, unknown>;
        expect(toSerializableProps(notSerializable)).toBe(notSerializable);
    });
});
