import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * What a build produced, so the server can link the right (content-hashed) files. Paths are
 * relative to the client assets directory, `/`-separated. Written next to the server bundle (never
 * in the publicly served directory).
 */
export interface ClientManifest {
    version: 1;
    /** How it was built. A development build carries source maps and must not go live. */
    mode?: 'production' | 'development';
    /** Changes whenever any served asset changes; tells clients a new deploy is live. */
    build: string;
    /** The module script to load. */
    entry: string;
    /** Chunks the entry imports statically (preloaded on every page). */
    entryImports: string[];
    /** Stylesheets for every page (Tailwind output, CSS imported by shared code). */
    css: string[];
    /** Per page: its chunk + the chunks it imports statically, and the CSS it imports. */
    pages: Record<string, { js: string[]; css: string[] }>;
}

export const MANIFEST_FILE = 'manifest.json';

/** Short, URL-safe content hash (base32-ish, upper case like esbuild's `[hash]`). */
export function contentHash(content: string | Buffer, length = 8): string {
    const digest = crypto.createHash('sha256').update(content).digest();
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
    let out = '';
    for (let i = 0; out.length < length; i++) out += alphabet[digest[i] % 32];
    return out;
}

/** Content-hashed asset names (`client-AB12CD34.js`) are safe to cache forever. */
export const HASHED_ASSET = /-[A-Z0-9]{8}\.(js|css|map|png|jpe?g|gif|svg|webp|avif|woff2?|ttf|otf)$/;

export function writeManifest(file: string, manifest: ClientManifest): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Write-then-rename so a concurrently reading server never sees a half-written file.
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf-8');
    fs.renameSync(tmp, file);
}

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

/** Read and validate a manifest; `null` if it is missing or malformed. */
export function readManifest(file: string): ClientManifest | null {
    let raw: unknown;
    try {
        raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch {
        return null;
    }
    const m = raw as Partial<ClientManifest>;
    if (
        !m ||
        m.version !== 1 ||
        typeof m.build !== 'string' ||
        typeof m.entry !== 'string' ||
        !isStringArray(m.entryImports) ||
        !isStringArray(m.css) ||
        !m.pages ||
        typeof m.pages !== 'object'
    ) {
        return null;
    }
    const pages: ClientManifest['pages'] = Object.create(null);
    for (const [key, value] of Object.entries(m.pages)) {
        if (value && isStringArray(value.js) && isStringArray(value.css)) pages[key] = { js: value.js, css: value.css };
    }
    const mode = m.mode === 'production' || m.mode === 'development' ? { mode: m.mode } : {};
    return { version: 1, ...mode, build: m.build, entry: m.entry, entryImports: m.entryImports, css: m.css, pages };
}

/**
 * Delete files under `dir` that an earlier build produced but the current one did not.
 * Only touches names this package generates (`prefix-HASH.ext`, `chunks/`, `assets/`), never
 * anything else a user may keep there.
 */
export function removeStaleFiles(dir: string, keep: Set<string>, owned: (rel: string) => boolean): void {
    const walk = (sub: string): void => {
        let entries: fs.Dirent[];
        try {
            entries = fs.readdirSync(path.join(dir, sub), { withFileTypes: true });
        } catch {
            return;
        }
        for (const entry of entries) {
            const rel = sub ? `${sub}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                walk(rel);
                continue;
            }
            if (!keep.has(rel) && owned(rel)) {
                try {
                    fs.rmSync(path.join(dir, rel), { force: true });
                } catch {
                    /* locked (Windows) — harmless, retried next build */
                }
            }
        }
    };
    walk('');
}
