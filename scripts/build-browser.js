// Builds ES-module copies of the browser modules (runtime + client hook) into dist/browser/.
// The host project's esbuild bundles these instead of tsc's CommonJS output, so react-router &
// co. are imported as ESM and tree-shaken. `client` lives in one shared chunk, so the runtime and
// the pages (which import `@expressjs-kusto/react/client`) always get the same context instance.
const path = require('path');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');

esbuild
    .build({
        absWorkingDir: root,
        entryPoints: { runtime: 'src/runtime.ts', client: 'src/client.ts' },
        outdir: 'dist/browser',
        bundle: true,
        splitting: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2020',
        jsx: 'automatic',
        chunkNames: 'shared-[hash]',
        external: ['react', 'react-dom', 'react-router', 'react-router-dom', 'react/*', 'react-dom/*'],
        logLevel: 'warning',
    })
    .catch(() => process.exit(1));
