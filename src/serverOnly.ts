import * as fs from 'fs';
import * as path from 'path';

/** Folders of `src/app` whose code belongs on the server (the framework's conventions). */
const SERVER_FOLDERS = ['db', 'extensions', 'injectable', 'repos', 'routes'];

export interface ServerOnlyHit {
    /** The server file, absolute. */
    file: string;
    /** How the browser bundle reached it, from the page down to the file (absolute paths). */
    chain: string[];
}

interface Metafile {
    inputs: Record<string, { imports: { path: string; external?: boolean }[] }>;
    outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }>;
}

/** The real path: a linked folder, or other letter case on Windows, is still the same file. */
export function realPath(file: string): string {
    try {
        return fs.realpathSync.native(file);
    } catch {
        return path.resolve(file);
    }
}

/** A stylesheet or image is no server code. */
function isCode(file: string): boolean {
    return /\.([cm]?[jt]sx?|json)$/i.test(file);
}

function isInside(dir: string, file: string): boolean {
    const rel = path.relative(dir, file);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Server code by convention: `*.server.ts(x)`, or a file in one of the server folders of `src/app`. */
export function isServerOnly(file: string, appDir: string | undefined, pagesDir: string): boolean {
    if (/\.server\.[cm]?[jt]sx?$/i.test(file)) return true;
    if (!appDir || !isCode(file)) return false;
    if (isInside(pagesDir, file)) return false; // pages may use any folder name
    return SERVER_FOLDERS.some((folder) => isInside(path.join(appDir, folder), file));
}

/**
 * Server files whose code really ended up in the browser bundle. Type-only imports and code that
 * was tree-shaken away do not count. Known limit: esbuild copies the values of a TypeScript `enum`
 * into the files using it, so a file that only provides enums is not reported.
 *
 * esbuild names files by their real path, seen from the real pages folder. Any of the folders may be a
 * link, so a file is looked for in the real server folders, and also where its import seems to lead
 * (`../repos/user` in a linked `views`).
 */
export function findServerOnly(meta: Metafile, baseDir: string, appDir: string | undefined): ServerOnlyHit[] {
    const realBase = realPath(baseDir);
    const abs = (p: string): string => path.resolve(realBase, p);
    const realFolders = appDir ? SERVER_FOLDERS.map((folder) => realPath(path.join(appDir, folder))) : [];
    const isHit = (p: string): boolean => {
        const file = abs(p);
        if (isServerOnly(file, appDir, realBase) || isServerOnly(path.resolve(baseDir, p), appDir, baseDir)) return true;
        return isCode(file) && !isInside(realBase, file) && realFolders.some((folder) => isInside(folder, file));
    };
    const shipped = new Set<string>();
    for (const out of Object.values(meta.outputs)) {
        for (const [input, { bytesInOutput }] of Object.entries(out.inputs)) if (bytesInOutput > 0) shipped.add(input);
    }
    const hits = [...shipped].filter((p) => !p.includes('node_modules') && isHit(p));
    if (hits.length === 0) return [];

    // Breadth-first from the generated entry: the shortest import chain to each file.
    const parent = new Map<string, string | null>();
    const imported = new Set(Object.values(meta.inputs).flatMap((i) => i.imports.map((x) => x.path)));
    const queue = Object.keys(meta.inputs).filter((p) => !imported.has(p));
    for (const root of queue) parent.set(root, null);
    for (let i = 0; i < queue.length; i++) {
        for (const imp of meta.inputs[queue[i]]?.imports ?? []) {
            if (imp.external || parent.has(imp.path) || !meta.inputs[imp.path]) continue;
            parent.set(imp.path, queue[i]);
            queue.push(imp.path);
        }
    }
    return hits.map((hit) => {
        const chain: string[] = [];
        for (let p: string | null | undefined = hit; p; p = parent.get(p)) chain.unshift(p);
        return { file: abs(hit), chain: chain.slice(parent.has(hit) && chain.length > 1 ? 1 : 0).map(abs) };
    });
}

/** One readable message naming each file and the imports that lead to it. */
export function describeServerOnly(hits: ServerOnlyHit[], rootDir: string): string {
    const show = (p: string): string => path.relative(rootDir, p).split(path.sep).join('/');
    return (
        `[kusto-react] ${hits.length} server file(s) are part of the browser bundle, so anyone can read their code ` +
        `(including any secret written in it):\n` +
        hits.map((h) => `  - ${h.chain.map(show).join(' -> ')}`).join('\n') +
        `\nMove what the page needs into a separate file, or import only types (import type).`
    );
}
