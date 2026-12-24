import * as fs from 'fs';
import * as path from 'path';
import { CLIENT_MODULE } from './constants';

/** Directory this package's modules live in (`dist/` when installed, `src/` under ts-jest). */
const OWN_DIR = __dirname;

/**
 * Absolute path of one of this package's own browser modules (`client`, `runtime`): the ES-module
 * build in `dist/browser/` when installed (tree-shakeable), else `.js` / `.ts` next to this file.
 */
export function ownModulePath(name: string): string {
    const candidates = [path.join(OWN_DIR, 'browser', name + '.js'), path.join(OWN_DIR, name + '.js'), path.join(OWN_DIR, name + '.ts')];
    for (const file of candidates) {
        if (fs.existsSync(file)) return file;
    }
    throw new Error(`[kusto-react] internal module "${name}" not found in ${OWN_DIR}`);
}

/** The `esbuild` option of `react()`. */
export type ConfigureBuild = (options: Record<string, any>, ctx: { side: 'client' | 'server'; production: boolean }) => void;

/** Options the rest of the package depends on. */
const OWNED = [
    'absWorkingDir', 'assetNames', 'bundle', 'chunkNames', 'entryNames', 'entryPoints', 'format', 'logLevel',
    'metafile', 'outExtension', 'outbase', 'outdir', 'outfile', 'platform', 'publicPath', 'splitting', 'stdin', 'write',
];

/** Let the app change the options of one build, then put back what this package relies on. */
export function configureBuild(
    options: Record<string, any>,
    configure: ConfigureBuild | undefined,
    ctx: { side: 'client' | 'server'; production: boolean },
): Record<string, any> {
    if (!configure) return options;
    const given: Record<string, any> = {
        ...options,
        loader: { ...options.loader },
        define: { ...options.define },
        plugins: [...options.plugins],
        ...(options.external ? { external: [...options.external] } : {}),
    };
    configure(given, ctx);
    for (const key of OWNED) {
        if (key in options) given[key] = options[key];
        else delete given[key];
    }
    // Added, not replaced: a hook that assigns a new list must not drop these.
    const plugins: unknown[] = given.plugins ?? [];
    given.plugins = [...plugins, ...options.plugins.filter((p: unknown) => !plugins.includes(p))];
    given.define = { ...given.define, ...options.define };
    if (options.external) given.external = [...new Set([...(given.external ?? []), ...options.external])];
    return given;
}

function isInside(dir: string, file: string): boolean {
    const rel = path.relative(dir, file);
    return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const REACT_PACKAGES = /^(react|react-dom|react-router|react-router-dom)(\/.*)?$/;
const DEDUPE_MARK = 'kusto-react:dedupe';

export interface KustoResolveOptions {
    /** The host project's pages dir: React packages are resolved from here. */
    pagesDir: string;
    /**
     * Resolve `react`, `react-dom` and `react-router(-dom)` imported by this package's own browser
     * modules from the host project, so the runtime and the pages share one copy of each (two
     * Reacts break hooks; two routers break context). Off for the server bundle, where these
     * packages are external.
     */
    dedupe: boolean;
}

/**
 * esbuild plugin: maps `@expressjs-kusto/react/client` to this package's client module (one
 * instance for the runtime and every page, whether the package is installed, linked or run from
 * source) and keeps a single copy of React and react-router in the bundle.
 */
export function kustoResolvePlugin(opts: KustoResolveOptions): { name: string; setup(build: any): void } {
    return {
        name: 'kusto-react-resolve',
        setup(build: any) {
            const clientFile = ownModulePath('client');
            const escaped = CLIENT_MODULE.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
            build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({ path: clientFile }));

            if (!opts.dedupe) return;
            build.onResolve({ filter: REACT_PACKAGES }, async (args: any) => {
                if (args.pluginData === DEDUPE_MARK || !args.importer || !isInside(OWN_DIR, args.importer)) return undefined;
                const result = await build.resolve(args.path, {
                    kind: args.kind,
                    resolveDir: opts.pagesDir,
                    pluginData: DEDUPE_MARK,
                });
                if (result.errors.length > 0) return { errors: result.errors };
                return { path: result.path, external: result.external, sideEffects: result.sideEffects };
            });
        },
    };
}
