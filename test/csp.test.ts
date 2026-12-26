import { allowNonce, extendPolicy, scriptsForbidden } from '../src/csp';

const NONCE = 'abc';
const CSP = 'Content-Security-Policy';
const REPORT_ONLY = 'Content-Security-Policy-Report-Only';

/** The part of a response that keeps headers. */
function response(headers: Record<string, string | string[]>) {
    const kept = new Map(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
    return {
        getHeader: (name: string) => kept.get(name.toLowerCase()),
        setHeader: (name: string, value: string | string[]) => void kept.set(name.toLowerCase(), value),
    };
}

describe('extendPolicy: inline scripts with the nonce may run', () => {
    test.each([
        ['the framework default', "default-src 'self';script-src 'self';style-src 'self'", "default-src 'self';script-src 'self' 'nonce-abc';style-src 'self'"],
        ['script-src-elem decides before script-src', "script-src 'self'; script-src-elem 'self' https://a.b", "script-src 'self'; script-src-elem 'self' https://a.b 'nonce-abc'"],
        ['default-src decides when there is no script-src, and stays as it is', "default-src 'self' cdn.x; img-src *", "default-src 'self' cdn.x; img-src *; script-src 'self' cdn.x 'nonce-abc'"],
        ['the first of two equal directives counts', "script-src 'self'; script-src *", "script-src 'self' 'nonce-abc'; script-src *"],
        ['names in any case', "Script-Src 'self'", "Script-Src 'self' 'nonce-abc'"],
        ['every policy of the header', "script-src 'self', script-src https:", "script-src 'self' 'nonce-abc', script-src https: 'nonce-abc'"],
        ["a hash switches 'unsafe-inline' off", "script-src 'unsafe-inline' 'sha256-x'", "script-src 'unsafe-inline' 'sha256-x' 'nonce-abc'"],
        ["so does 'strict-dynamic'", "script-src 'unsafe-inline' 'strict-dynamic'", "script-src 'unsafe-inline' 'strict-dynamic' 'nonce-abc'"],
        ['another nonce', "script-src 'nonce-other'", "script-src 'nonce-other' 'nonce-abc'"],
    ])('%s', (_name, before, after) => {
        expect(extendPolicy(before, NONCE)).toBe(after);
    });

    test.each([
        // A nonce would switch 'unsafe-inline' off, and with it the inline scripts of the app.
        ["'unsafe-inline' allows them already", "script-src 'self' 'unsafe-inline'"],
        ['the nonce is allowed already', "script-src 'self' 'nonce-abc'"],
        ['the app wants no script (the page is not streamed then)', "script-src 'none'"],
        ['no directive for scripts', 'img-src *; frame-ancestors x.y'],
        ['an empty header', ''],
    ])('unchanged: %s', (_name, policy) => {
        expect(extendPolicy(policy, NONCE)).toBe(policy);
    });
});

describe('allowNonce: the headers of a response', () => {
    test('both kinds of header are extended', () => {
        const res = response({ [CSP]: "script-src 'self'", [REPORT_ONLY]: ["script-src 'self'", 'img-src *'] });
        allowNonce(res, NONCE);
        expect(res.getHeader(CSP)).toBe("script-src 'self' 'nonce-abc'");
        expect(res.getHeader(REPORT_ONLY)).toEqual(["script-src 'self' 'nonce-abc'", 'img-src *']);
    });

    test('a response without a policy gets none', () => {
        const res = response({});
        allowNonce(res, NONCE);
        expect(res.getHeader(CSP)).toBeUndefined();
        expect(res.getHeader(REPORT_ONLY)).toBeUndefined();
    });
});

describe('scriptsForbidden: the app wants no script at all', () => {
    test.each([
        ["script-src 'none'", true],
        ['script-src; img-src *', true], // no source at all
        ["default-src 'none'; style-src 'self'", true],
        ["default-src 'self', script-src 'none'", true],
        ['sandbox', true],
        ['sandbox allow-forms', true],
        ['sandbox allow-scripts allow-forms', false],
        ["default-src 'none'; script-src 'self'", false],
        ["script-src 'self'", false],
    ])('%s: %s', (policy, forbidden) => {
        expect(scriptsForbidden(response({ [CSP]: policy }))).toBe(forbidden);
    });

    test('not when it is only reported, or without a policy', () => {
        expect(scriptsForbidden(response({ [REPORT_ONLY]: "script-src 'none'" }))).toBe(false);
        expect(scriptsForbidden(response({}))).toBe(false);
    });
});
