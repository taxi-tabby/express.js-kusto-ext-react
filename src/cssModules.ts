import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';

const SHEET = 'kusto-css:';

const isModuleCss = (file: string): boolean => /\.module\.css$/i.test(file);
const isRelative = (p: string): boolean => /^\.\.?[\\/]/.test(p);
const posix = (p: string): string => p.replace(/\\/g, '/');

interface CompiledModule {
    /** JS module exporting the class names (named exports + default map). */
    js: string;
    /** The file's own rules, with the final class names. */
    css: string;
}

/**
 * esbuild plugin that gives CSS Modules class names which depend only on the source path:
 * `<file>_<hash of the path>_<name>`.
 *
 * esbuild picks these names per build (`Card_title`, and `a`, `b`, ... when minifying), so the
 * minified client bundle and the server bundle disagree: server-rendered HTML would carry class
 * names no stylesheet defines, and hydration does not repair attributes. Both builds use this
 * plugin with the same `root`, so they always agree.
 *
 * Each file is compiled on its own; a file it takes classes from (`composes: x from './y.module.css'`)
 * is imported, not inlined, so its rules are in the bundle once.
 */
export function cssModulesPlugin(root: string): { name: string; setup(build: any): void } {
    return {
        name: 'kusto-css-modules',
        setup(build: any) {
            const compiled = new Map<string, Promise<CompiledModule>>();
            build.onStart(() => compiled.clear()); // a reused build context must see edited files
            const compile = (file: string): Promise<CompiledModule> => {
                let pending = compiled.get(file);
                if (!pending) {
                    pending = compileModule(build.esbuild, root, file);
                    compiled.set(file, pending);
                }
                return pending;
            };

            // The JS side: `import s from './Card.module.css'`.
            build.onLoad({ filter: /\.module\.css$/i, namespace: 'file' }, async ({ path: file }: { path: string }) =>
                compile(file).then(
                    ({ js }) => ({ contents: `import ${JSON.stringify(SHEET + file)};\n${js}`, loader: 'js', resolveDir: path.dirname(file) }),
                    asErrors,
                ));
            // The CSS side: the sheet itself, whoever asks for it (the JS above, another module, plain CSS).
            build.onResolve({ filter: new RegExp(`^${SHEET}`) }, (a: any) => ({ path: path.normalize(a.path.slice(SHEET.length)), namespace: 'kusto-css' }));
            build.onResolve({ filter: /\.module\.css$/i }, async (a: any) => {
                if (a.kind !== 'import-rule' || a.pluginData === SHEET) return undefined;
                const found = await build.resolve(a.path, { kind: a.kind, resolveDir: a.resolveDir, importer: a.importer, pluginData: SHEET });
                if (found.errors.length > 0) return { errors: found.errors };
                return found.external ? { path: found.path, external: true } : { path: found.path, namespace: 'kusto-css' };
            });
            build.onLoad({ filter: /.*/, namespace: 'kusto-css' }, async (a: any) =>
                compile(a.path).then(({ css }) => ({ contents: css, loader: 'css', resolveDir: path.dirname(a.path) }), asErrors));
        },
    };
}

/** Errors of the inner build, already pointing at the stylesheet: hand them to the real build. */
function asErrors(error: any): { errors: any[] } {
    if (!Array.isArray(error?.errors)) throw error;
    return { errors: error.errors };
}

/**
 * `Card.module.css` -> `Card_1f3a9c55`, unique per path and equal on every machine. It must start with
 * a letter: esbuild drops everything before the first one, which could be the whole hash.
 */
function moduleId(root: string, file: string): string {
    const name = path.basename(file).replace(/\.module\.css$/i, '').replace(/[^\w-]/g, '_');
    const hash = createHash('sha256').update(posix(path.relative(root, file))).digest('hex').slice(0, 8);
    return `${/^[A-Za-z]/.test(name) ? '' : 'c'}${name}_${hash}`;
}

async function compileModule(esbuild: any, root: string, entry: string): Promise<CompiledModule> {
    const deps = new Set<string>();
    const fileOf = new Map<string, string>([[moduleId(root, entry), entry]]);
    const result = await esbuild.build({
        stdin: { contents: `export { default } from "entry";`, resolveDir: path.dirname(entry) },
        absWorkingDir: path.dirname(entry),
        bundle: true,
        write: false,
        outdir: 'out',
        format: 'cjs',
        logLevel: 'silent',
        plugins: [
            {
                name: 'kusto-css-names',
                setup(b: any) {
                    b.onResolve({ filter: /.*/ }, async (a: any) => {
                        if (a.kind === 'entry-point' || a.pluginData === SHEET) return undefined;
                        if (a.path === 'entry' && !a.pluginData) return { path: moduleId(root, entry), namespace: 'm', pluginData: entry };
                        const from = path.dirname(a.pluginData as string);
                        // Images, fonts and `@import` are left to the outer build, from the right folder.
                        if (a.kind === 'url-token' || a.kind === 'import-rule') {
                            // Another module's `@import`s come with that module's own sheet.
                            if (a.kind === 'import-rule' && a.pluginData !== entry) return { path: 'none', namespace: 'none' };
                            // Checked here because the outer build sees regenerated CSS with other line numbers.
                            const local = path.resolve(from, a.path.replace(/[?#].*$/, ''));
                            if (isRelative(a.path) && !fs.existsSync(local)) return { errors: [{ text: `Could not resolve "${a.path}"` }] };
                            return { path: a.path, external: true };
                        }
                        let target = path.resolve(from, a.path);
                        if (!isRelative(a.path) && !fs.existsSync(target)) {
                            const found = await b.resolve(a.path, { kind: a.kind, resolveDir: from, pluginData: SHEET });
                            if (found.errors.length > 0) return { errors: found.errors };
                            target = found.path;
                        }
                        if (!fs.existsSync(target)) return { errors: [{ text: `Could not resolve "${a.path}"` }] };
                        deps.add(target);
                        fileOf.set(moduleId(root, target), target);
                        return { path: moduleId(root, target), namespace: 'm', pluginData: target };
                    });
                    b.onLoad({ filter: /.*/, namespace: 'none' }, () => ({ contents: '', loader: 'css' }));
                    b.onLoad({ filter: /.*/, namespace: 'm' }, (a: any) => ({
                        contents: fs.readFileSync(a.pluginData, 'utf8'),
                        loader: 'local-css',
                        pluginData: a.pluginData,
                    }));
                },
            },
        ],
    }).catch((error: any) => {
        for (const e of error?.errors ?? []) {
            e.pluginName = '';
            const file = e.location && fileOf.get(String(e.location.file).replace(/^m:/, ''));
            if (file) Object.assign(e.location, { file: posix(path.relative(root, file)), namespace: 'file' });
        }
        throw error;
    });
    const output = (ext: string): string => result.outputFiles.find((o: any) => o.path.endsWith(ext))?.text ?? '';
    return { js: exportNames(output('.js')), css: ownRules(output('.css'), moduleId(root, entry), [...deps]) };
}

/**
 * Turn esbuild's class map into a module with a default export (`s.title`) and named ones
 * (`import { title }`), like esbuild's own CSS Modules. The code run here is esbuild's output for a
 * stylesheet: one object of strings.
 */
function exportNames(code: string): string {
    const mod = { exports: {} as { default?: Record<string, string> } };
    new Function('module', 'exports', code)(mod, mod.exports);
    const names = mod.exports.default ?? {};
    const named = Object.keys(names).filter((n) => n !== 'default');
    return (
        named.map((n, i) => `var c${i} = ${JSON.stringify(names[n])};\n`).join('') +
        `export { ${named.map((n, i) => `c${i} as ${JSON.stringify(n)}`).join(', ')} };\n` +
        `export default ${JSON.stringify(names)};\n`
    );
}

/**
 * esbuild writes the rules of every file it bundled, each after a `/* m:<id> *\/` line. Keep the
 * entry's own block (and hoisted external `@import`s) and import the others instead.
 */
function ownRules(css: string, id: string, deps: string[]): string {
    const parts = css.split(/^[ \t]*\/\* m:([\w-]+) \*\/[ \t]*$/m);
    let own = '';
    for (let i = 1; i < parts.length; i += 2) if (parts[i] === id) own += parts[i + 1];
    return deps.map((d) => `@import ${JSON.stringify(SHEET + posix(d))};\n`).join('') + parts[0] + own;
}
