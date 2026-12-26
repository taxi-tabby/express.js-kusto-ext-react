/** Content-Security-Policy of a streamed page: React puts late parts in place with inline scripts. */

const ENFORCED = 'Content-Security-Policy';
const REPORT_ONLY = 'Content-Security-Policy-Report-Only';

/** The directives that can decide about an inline `<script>`. The first one a policy has counts. */
const SCRIPT_DIRECTIVES = ['script-src-elem', 'script-src', 'default-src'];

interface Directive {
    name: string;
    /** Lower case: only keywords are compared. */
    sources: string[];
    text: string;
}

function parse(policy: string): Directive[] {
    return policy.split(';').map((text) => {
        const [name, ...sources] = text.trim().toLowerCase().split(/\s+/);
        return { name, sources, text };
    });
}

function scriptDirective(directives: Directive[]): Directive | undefined {
    for (const name of SCRIPT_DIRECTIVES) {
        const found = directives.find((d) => d.name === name);
        if (found) return found;
    }
    return undefined;
}

const matchesNothing = ({ sources }: Directive): boolean => sources.every((source) => source === "'none'");

/** `'unsafe-inline'` counts only without the sources that replace it. */
const allowsInline = ({ sources }: Directive): boolean =>
    sources.includes("'unsafe-inline'") && !sources.some((source) => /^'(nonce-|sha\d+-|strict-dynamic')/.test(source));

function extendOne(policy: string, nonce: string): string {
    const directives = parse(policy);
    const directive = scriptDirective(directives);
    const source = `'nonce-${nonce}'`;
    if (!directive || matchesNothing(directive) || allowsInline(directive) || directive.text.includes(source)) return policy;
    if (directive.name === 'default-src') {
        const sources = directive.text.trim().split(/\s+/).slice(1).join(' ');
        return `${policy.replace(/[;\s]+$/, '')}; script-src ${sources} ${source}`;
    }
    return directives.map((d) => (d === directive ? `${d.text.trimEnd()} ${source}` : d.text)).join(';');
}

/** A header value (which may hold several policies) under which inline scripts with the nonce run. */
export function extendPolicy(header: string, nonce: string): string {
    return header.split(',').map((policy) => extendOne(policy, nonce)).join(',');
}

/** Let inline scripts with the nonce run in this response. */
export function allowNonce(res: any, nonce: string): void {
    for (const name of [ENFORCED, REPORT_ONLY]) {
        const value = res.getHeader?.(name);
        if (value === undefined) continue;
        res.setHeader(name, Array.isArray(value) ? value.map((v) => extendPolicy(String(v), nonce)) : extendPolicy(String(value), nonce));
    }
}

/** The app allows no script on this page, so a late part could not be put in place either. */
export function scriptsForbidden(res: any): boolean {
    const value: unknown = res.getHeader?.(ENFORCED) ?? '';
    return String(value) // joins several headers with a comma, as browsers do
        .split(',')
        .map(parse)
        .some((directives) => {
            const scripts = scriptDirective(directives);
            const sandbox = directives.find((d) => d.name === 'sandbox');
            return (!!scripts && matchesNothing(scripts)) || (!!sandbox && !sandbox.sources.includes('allow-scripts'));
        });
}
