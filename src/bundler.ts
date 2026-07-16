import * as fs from 'fs';
import * as path from 'path';
import type { DiscoveredPage } from './types';

const PAGE_EXTENSIONS = ['.tsx', '.jsx', '.ts', '.js'];

/** Recursively discover page component files under `pagesDir` (filename order, nested keys joined by `/`). */
export function discoverPages(pagesDir: string): DiscoveredPage[] {
    if (!fs.existsSync(pagesDir)) return [];
    const out: DiscoveredPage[] = [];

    const walk = (dir: string, prefix: string): void => {
        const entries = fs
            .readdirSync(dir, { withFileTypes: true })
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walk(full, prefix ? `${prefix}/${entry.name}` : entry.name);
                continue;
            }
            if (entry.name.endsWith('.d.ts')) continue;
            const ext = path.extname(entry.name);
            if (!PAGE_EXTENSIONS.includes(ext)) continue;
            const base = entry.name.slice(0, -ext.length);
            if (base.endsWith('.test') || base.endsWith('.spec')) continue;
            const key = prefix ? `${prefix}/${base}` : base;
            out.push({ key, importPath: `./${key}` });
        }
    };

    walk(pagesDir, '');
    return out;
}

/**
 * Generate the shared prelude both entries embed: namespace-import every page and build
 * `__KUSTO_REGISTRY` (page key -> default-exported component). Kept in one place so the client
 * and server registries can never drift.
 *
 * - Namespace imports (`import * as P0`, not `import P0 from`): a module co-located under the
 *   pages dir with only named exports (a shared helper) must not break the whole bundle. A
 *   namespace import always resolves and `P.default` is undefined when there is no default
 *   export, whereas a default import makes esbuild hard-fail the ENTIRE build for such a module.
 * - A page is a module with a default export (its component); named-export-only modules are
 *   helpers and are skipped (and named once in dev) rather than registered.
 * - Null-prototype maps: page keys come from filenames, so a file named `__proto__` or
 *   `constructor` must not collide with `Object.prototype` (a `{}` literal would treat
 *   `"__proto__": P` as a prototype setter, and `{}[name]` could inherit a truthy member).
 */
export function generateRegistrySource(pages: DiscoveredPage[]): string {
    const imports = pages.map((p, i) => `import * as P${i} from ${JSON.stringify(p.importPath)};`).join('\n');
    const assigns = pages.map((p, i) => `__KUSTO_MODULES[${JSON.stringify(p.key)}] = P${i};`).join('\n');
    return `${imports}

var __KUSTO_MODULES = Object.create(null);
${assigns}
var __KUSTO_REGISTRY = Object.create(null);
var __KUSTO_SKIPPED = [];
for (var __key in __KUSTO_MODULES) {
  var __mod = __KUSTO_MODULES[__key];
  if (__mod && __mod.default) __KUSTO_REGISTRY[__key] = __mod.default;
  else __KUSTO_SKIPPED.push(__key);
}
if (__KUSTO_SKIPPED.length && process.env.NODE_ENV !== 'production') {
  console.warn('[kusto-react] Ignored ' + __KUSTO_SKIPPED.length + ' module(s) under the pages dir with no default export (treated as helpers, not pages): ' + __KUSTO_SKIPPED.join(', ') + '. If one should be a page, add a default export.');
}`;
}

/** Generate the client entry source that imports every page and mounts the one named by `window.__KUSTO_PAGE__`. */
export function generateEntrySource(pages: DiscoveredPage[]): string {
    return `import React from 'react';
import { createRoot, hydrateRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
${generateRegistrySource(pages)}

function __kustoMount() {
  var w = window;
  var name = w.__KUSTO_PAGE__;
  var props = w.__KUSTO_PROPS__ || {};
  var el = document.getElementById('root');
  if (!el) return;
  var Page = name ? __KUSTO_REGISTRY[name] : undefined;
  if (!Page) {
    el.textContent = 'Kusto React: page "' + name + '" was not found in the client bundle.';
    return;
  }
  var element = React.createElement(BrowserRouter, null, React.createElement(Page, props));
  if (w.__KUSTO_SSR__) {
    hydrateRoot(el, element);
  } else {
    createRoot(el).render(element);
  }
}

__kustoMount();
`;
}

export interface BuildClientOptions {
    /** Absolute path to the pages directory. */
    pagesDir: string;
    /** Absolute path of the bundle to write. */
    outFile: string;
    /** Production mode (minify, no sourcemap). */
    production: boolean;
}

export interface BuildClientResult {
    pages: DiscoveredPage[];
    outFile: string;
}

/** Bundle all discovered pages + the client runtime into a single browser IIFE via esbuild. */
export async function buildClientBundle(opts: BuildClientOptions): Promise<BuildClientResult> {
    const pages = discoverPages(opts.pagesDir);
    const entrySource = generateEntrySource(pages);
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    await esbuild.build({
        stdin: {
            contents: entrySource,
            resolveDir: opts.pagesDir,
            sourcefile: '__kusto_react_entry.tsx',
            loader: 'tsx',
        },
        bundle: true,
        outfile: opts.outFile,
        platform: 'browser',
        format: 'iife',
        jsx: 'automatic',
        minify: opts.production,
        sourcemap: !opts.production,
        logLevel: 'silent',
        define: { 'process.env.NODE_ENV': JSON.stringify(opts.production ? 'production' : 'development') },
    });

    return { pages, outFile: opts.outFile };
}
