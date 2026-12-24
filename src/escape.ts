export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Serialize JSON safely for inlining in HTML: `<`, `>` and `&` become `\u003c`-style escapes,
 * which are still valid JSON but can never close the `<script>` or open a comment.
 */
export function jsonForScript(value: unknown): string {
    return (JSON.stringify(value ?? null) ?? 'null')
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}
