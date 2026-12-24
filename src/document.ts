/** Structured `<head>` / `<body>` markup: tags are data, and only this module turns them into HTML. */
import { escapeHtml, jsonForScript } from './escape';

/** One HTML element. Attribute values and `text` are escaped, so request data is safe in them. */
export interface HtmlTag {
    /** Element name, e.g. `meta`, `link`, `script`, `div`. */
    tag: string;
    /** `true` renders the bare attribute; `false`, `null` and `undefined` leave it out. */
    attrs?: Record<string, string | number | boolean | null | undefined>;
    /** Text content. In `script` and `style` it is code: never build it from request data, use `json`. */
    text?: string;
    /** For `script`: a value serialized so that it can never close the element. Default `type`: `application/json`. */
    json?: unknown;
    children?: HtmlTag[];
    /**
     * Tags with the same key replace the ones of a less specific level (`react({ head })`, then
     * `react({ document })`, then the route's `document`). Default: the name of a `meta` tag (with
     * its `media`), and `link rel="canonical"`. Tags within one list never replace each other.
     */
    key?: string;
}

/** What a `document` hook may add to a page's HTML. */
export interface DocumentParts {
    /** Tags at the end of `<head>`. */
    head?: HtmlTag[];
    /** Tags after `#root`, before the page's scripts. React does not touch them. */
    bodyEnd?: HtmlTag[];
    /** Attributes of `<html>`, e.g. `{ lang: 'ko' }`. */
    htmlAttrs?: HtmlTag['attrs'];
    /** Attributes of `<body>`. */
    bodyAttrs?: HtmlTag['attrs'];
}

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
/** Attributes that make the browser load or open what they name. */
const URL_ATTRS = new Set(['href', 'xlink:href', 'src', 'action', 'formaction', 'data', 'poster', 'background', 'ping']);

function fail(message: string): never {
    throw new Error(`[kusto-react] ${message}`);
}

/** The URL the way a browser reads its scheme: without whitespace and control characters. */
const compactUrl = (value: string): string => value.replace(/[\u0000-\u0020\u007f-\u00a0]/g, '').toLowerCase();

function checkUrl(tag: string, name: string, value: string): void {
    const url = compactUrl(value);
    if (/^(javascript|vbscript):/.test(url)) fail(`<${tag} ${name}> must not be a script URL.`);
    // A data: URL is only a picture or a font in most places, but a document or a script in these.
    if (url.startsWith('data:') && ['script', 'iframe', 'object', 'embed', 'base', 'a', 'form'].includes(tag)) {
        fail(`<${tag} ${name}> must not be a data: URL.`);
    }
}

export function renderAttrs(attrs: HtmlTag['attrs'], tag: string): string {
    let out = '';
    for (const [name, value] of Object.entries(attrs ?? {})) {
        if (value === null || value === undefined || value === false) continue;
        if (!/^[A-Za-z_:][A-Za-z0-9_:.-]*$/.test(name)) fail(`Invalid attribute name ${JSON.stringify(name)} on <${tag}>.`);
        const lower = name.toLowerCase();
        if (lower.startsWith('on')) fail(`<${tag} ${name}>: event handler attributes are not allowed. Use a script.`);
        if (lower === 'srcdoc') fail(`<${tag} srcdoc> is not allowed.`);
        if (value === true) {
            out += ` ${name}`;
            continue;
        }
        const text = String(value);
        if (URL_ATTRS.has(lower)) checkUrl(tag, name, text);
        out += ` ${name}="${escapeHtml(text)}"`;
    }
    return out;
}

function attr(tag: HtmlTag, name: string): string | undefined {
    for (const [key, value] of Object.entries(tag.attrs ?? {})) {
        if (key.toLowerCase() === name && value !== null && value !== undefined && value !== false) return String(value);
    }
    return undefined;
}

/** HTML of one tag. Throws on anything that could run script the author did not write as one. */
export function renderTag(node: HtmlTag, nonce?: string): string {
    if (!node || typeof node.tag !== 'string' || !/^[A-Za-z][A-Za-z0-9-]*$/.test(node.tag)) {
        fail(`Invalid tag name ${JSON.stringify(node?.tag)}.`);
    }
    const tag = node.tag.toLowerCase();
    if (tag === 'title') fail('Set the page title with the `title` option, not with a <title> tag.');
    if (tag === 'meta' && /^refresh$/i.test(attr(node, 'http-equiv')?.trim() ?? '')) {
        const target = compactUrl(attr(node, 'content') ?? '');
        if (/(javascript|vbscript|data):/.test(target)) fail('<meta http-equiv="refresh"> must not open a script or data: URL.');
    }

    const attrs: HtmlTag['attrs'] = { ...node.attrs };
    const hasJson = 'json' in node && node.json !== undefined;
    if (hasJson && tag !== 'script') fail(`<${tag}>: \`json\` is only for <script>.`);
    if (hasJson && attr(node, 'type') === undefined) attrs.type = 'application/json';
    const nonced = tag === 'script' || tag === 'style' || (tag === 'link' && /^(modulepreload|preload|stylesheet)$/i.test(attr(node, 'rel') ?? ''));
    if (nonce && nonced && attr(node, 'nonce') === undefined) attrs.nonce = nonce;

    const open = `<${tag}${renderAttrs(attrs, tag)}>`;
    if (VOID.has(tag)) {
        if (node.text !== undefined || node.children?.length) fail(`<${tag}> cannot have content.`);
        return open;
    }
    let content = '';
    if (hasJson) {
        content = jsonForScript(node.json);
    } else if (tag === 'script' || tag === 'style') {
        content = node.text ?? '';
        // `<!--` changes how the parser finds the end of a script.
        if (/<\/(script|style)|<!--/i.test(content)) fail(`<${tag}> text must not contain "</script", "</style" or "<!--".`);
        if (node.children?.length) fail(`<${tag}> cannot have children.`);
    } else {
        content = escapeHtml(node.text ?? '') + (node.children ?? []).map((child) => renderTag(child, nonce)).join('');
    }
    return `${open}${content}</${tag}>`;
}

export function renderTags(tags: HtmlTag[], nonce?: string): string {
    return tags.map((t) => `${renderTag(t, nonce)}\n`).join('');
}

/** Identity of a tag across levels, or `undefined` for a tag that is always added. */
function tagKey(node: HtmlTag): string | undefined {
    if (node.key !== undefined) return `key:${node.key}`;
    const tag = String(node.tag).toLowerCase();
    if (tag === 'meta') {
        const name = attr(node, 'name') ?? attr(node, 'property') ?? attr(node, 'http-equiv');
        if (name === undefined) return attr(node, 'charset') === undefined ? undefined : 'meta:charset';
        return `meta:${name.toLowerCase()}|${attr(node, 'media') ?? ''}`;
    }
    if (tag === 'link' && attr(node, 'rel')?.toLowerCase() === 'canonical') return 'link:canonical';
    return undefined;
}

/**
 * One list from several levels, least specific first. A key used in a later list removes the
 * tags with that key from the earlier ones; repeated tags within a list (two `theme-color` or
 * `og:image` tags) are all kept.
 */
export function mergeTags(...lists: (HtmlTag[] | undefined)[]): HtmlTag[] {
    let out: HtmlTag[] = [];
    for (const list of lists) {
        if (!list || list.length === 0) continue;
        const keys = new Set(list.map(tagKey).filter((k): k is string => k !== undefined));
        out = out.filter((t) => {
            const key = tagKey(t);
            return key === undefined || !keys.has(key);
        });
        out.push(...list);
    }
    return out;
}

/** Combine the parts of several `document` hooks, least specific first. */
export function mergeParts(...parts: (DocumentParts | void | undefined)[]): DocumentParts {
    const given = parts.filter((p): p is DocumentParts => !!p);
    return {
        head: mergeTags(...given.map((p) => p.head)),
        bodyEnd: mergeTags(...given.map((p) => p.bodyEnd)),
        htmlAttrs: Object.assign({}, ...given.map((p) => p.htmlAttrs)),
        bodyAttrs: Object.assign({}, ...given.map((p) => p.bodyAttrs)),
    };
}

/** The tags contain a `<meta name="…">` with this name. */
export function hasMeta(tags: HtmlTag[], name: string): boolean {
    return tags.some((t) => String(t.tag).toLowerCase() === 'meta' && attr(t, 'name')?.toLowerCase() === name);
}
