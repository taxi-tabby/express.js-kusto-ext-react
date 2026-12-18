import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';

/**
 * Tailwind 4.3.4+ cannot load inside Jest's module sandbox: `@tailwindcss/node` calls
 * `module.registerHooks()`, which Jest refuses, and requires ESM-only dependencies. Production
 * code runs on plain Node, where it works. Tests therefore run the real `compileCss` from
 * src/tailwind.ts in a separate Node process (bundled on the fly with esbuild, packages external).
 */
let script: string | null = null;

function compiledScript(): string {
    if (script) return script;
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const esbuild = require('esbuild');
    // Inside the project, so the runner resolves postcss / tailwind from its node_modules.
    const dir = path.resolve(__dirname, '..', '.tmp-tailwind-runner');
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, `runner-${process.pid}.cjs`);
    esbuild.buildSync({
        stdin: {
            contents: `
                const { compileCss } = require(${JSON.stringify(path.resolve(__dirname, '..', '..', 'src', 'tailwind.ts'))});
                compileCss(JSON.parse(process.argv[2])).then(
                    (css) => process.stdout.write(css),
                    (error) => { process.stderr.write(String(error && error.stack || error)); process.exit(1); },
                );`,
            resolveDir: path.resolve(__dirname, '..', '..'),
            loader: 'js',
        },
        bundle: true,
        platform: 'node',
        format: 'cjs',
        packages: 'external',
        outfile: out,
        logLevel: 'silent',
    });
    script = out;
    return out;
}

export interface CompileCssArgs {
    cssEntry: string;
    baseDir: string;
    production: boolean;
}

export function compileCssOutOfProcess(opts: CompileCssArgs): Promise<string> {
    const file = compiledScript();
    return new Promise((resolve, reject) => {
        execFile(
            process.execPath,
            [file, JSON.stringify(opts)],
            { cwd: path.resolve(__dirname, '..', '..'), maxBuffer: 64 * 1024 * 1024 },
            (error, stdout, stderr) => (error ? reject(new Error(stderr || error.message)) : resolve(stdout)),
        );
    });
}
