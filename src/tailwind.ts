import * as fs from 'fs';
import * as path from 'path';

const DEFAULT_INPUT = '@import "tailwindcss";\n';

export interface BuildCssOptions {
    /** Absolute path to the input CSS. If it does not exist, a default `@import "tailwindcss";` is used. */
    cssEntry: string;
    /** Absolute path of the CSS file to write. */
    outFile: string;
    /** Directory Tailwind scans for class usage. */
    baseDir: string;
    /** Production mode (minify the output). */
    production: boolean;
}

export interface BuildCssResult {
    outFile: string;
}

type TailwindPlugin = (opts: { base: string; optimize: boolean }) => unknown;

/**
 * Native `import()`. TypeScript (CommonJS output) would turn a literal `import()` into
 * `require()`, which is exactly what must be avoided here.
 */
// eslint-disable-next-line @typescript-eslint/no-implied-eval
const importEsm = new Function('specifier', 'return import(specifier)') as (specifier: string) => Promise<any>;

let tailwindPlugin: Promise<TailwindPlugin> | null = null;

function isRequireEsmError(error: unknown): boolean {
    const code = (error as { code?: string })?.code;
    return code === 'ERR_REQUIRE_ESM' || code === 'ERR_REQUIRE_ASYNC_MODULE';
}

/**
 * Load `@tailwindcss/postcss`. Since Tailwind 4.3.4 its CommonJS build requires an ESM-only
 * dependency (magic-string 1.x), which only works on Node versions with `require(esm)` (20.19+,
 * 22.12+). On older Node versions that `require` throws, so fall back to the package's ES-module
 * build, which imports the dependency natively.
 */
export function loadTailwindPlugin(): Promise<TailwindPlugin> {
    if (!tailwindPlugin) {
        tailwindPlugin = (async () => {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                return require('@tailwindcss/postcss') as TailwindPlugin;
            } catch (error) {
                if (!isRequireEsmError(error)) throw error;
                const mod = await importEsm('@tailwindcss/postcss');
                return (mod.default ?? mod) as TailwindPlugin;
            }
        })();
        tailwindPlugin.catch(() => {
            tailwindPlugin = null; // a later build may retry (e.g. after the package is installed)
        });
    }
    return tailwindPlugin;
}

/** Compile Tailwind CSS (v4) for the discovered pages and return the stylesheet. */
export async function compileCss(opts: Omit<BuildCssOptions, 'outFile'>): Promise<string> {
    const hasEntry = fs.existsSync(opts.cssEntry);
    const input = hasEntry ? fs.readFileSync(opts.cssEntry, 'utf-8') : DEFAULT_INPUT;
    const from = hasEntry ? opts.cssEntry : path.join(opts.baseDir, '__kusto_tailwind.css');

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const postcss = require('postcss');
    const tailwind = await loadTailwindPlugin();

    const result = await postcss([tailwind({ base: opts.baseDir, optimize: opts.production })]).process(input, { from });
    return result.css as string;
}

/** Compile Tailwind CSS (v4) for the discovered pages and write the result to `outFile`. */
export async function buildCss(opts: BuildCssOptions): Promise<BuildCssResult> {
    const css = await compileCss(opts);
    fs.mkdirSync(path.dirname(opts.outFile), { recursive: true });
    fs.writeFileSync(opts.outFile, css, 'utf-8');
    return { outFile: opts.outFile };
}
