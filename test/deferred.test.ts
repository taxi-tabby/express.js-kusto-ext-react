import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as React from 'react';
import { renderToString } from 'react-dom/server';
import { Await, useAsyncError } from 'react-router-dom';
import { Deferred } from '../src/deferred';
import { settledPromise } from '../src/settled';

/** What a visitor reads instead of a part that failed. */
const TEXT = 'This part of the page could not be loaded.';
const later = <T>(ms: number, value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), ms));

describe('Deferred: the promises among the props of a page', () => {
    test('props without a promise need nothing', () => {
        expect(Deferred.from({ a: 1, b: { then: 'not a function' }, c: null }, 1000)).toBeNull();
    });

    test('they are split from the values that are sent first', async () => {
        const deferred = Deferred.from({ a: 1, late: later(5, 'x'), b: 'two' }, 1000)!;
        expect(deferred.props).toEqual({ a: 1, b: 'two' });
        expect(deferred.waiting).toBe(true);
        expect(deferred.results()).toEqual({ late: null });
        expect(await deferred.all()).toEqual({ late: { value: 'x' } });
        expect(deferred.waiting).toBe(false);
    });

    test('the server renders with what the browser gets: the JSON of the value', async () => {
        const deferred = Deferred.from(
            { data: Promise.resolve({ at: new Date(0), gone: undefined, list: [1, undefined] }), none: Promise.resolve(undefined) },
            1000,
        )!;
        const promises = deferred.promises();
        await deferred.all();
        const json = { at: '1970-01-01T00:00:00.000Z', list: [1, null] };
        expect(deferred.results()).toStrictEqual({ data: { value: json }, none: {} });
        expect(await promises.data).toStrictEqual(json);
        expect(await promises.none).toBeUndefined();
    });

    test('a query that starts when somebody waits for it (Prisma, Knex) is started, once', async () => {
        const then = jest.fn((resolve: (value: string) => void) => resolve('rows'));
        const deferred = Deferred.from({ rows: { then } }, 1000)!;
        const promises = deferred.promises();
        await deferred.all();
        expect(await promises.rows).toBe('rows');
        expect(then).toHaveBeenCalledTimes(1);
    });

    test('of a failure the browser gets a fixed text, and the server the original error', async () => {
        const error = new Error('password=hunter2');
        const deferred = Deferred.from({ ok: Promise.resolve(1), bad: Promise.reject(error) }, 1000)!;
        const promises = deferred.promises();
        await deferred.all();
        expect(deferred.results()).toEqual({ ok: { value: 1 }, bad: { error: TEXT } });
        await expect(promises.bad).rejects.toThrow(new Error(TEXT));
        // Asked for later, when the page is on its way.
        const failures: unknown[] = [];
        deferred.onFailure((name, e) => failures.push([name, e]));
        expect(failures).toEqual([['bad', error]]);
    });

    test('a failure that comes after the listener is reported too', async () => {
        const error = new Error('gone');
        const deferred = Deferred.from({ bad: later(10, 0).then(() => Promise.reject(error)) }, 1000)!;
        const failures: unknown[] = [];
        deferred.onFailure((name, e) => failures.push([name, e]));
        expect(failures).toEqual([]);
        await deferred.all();
        expect(failures).toEqual([['bad', error]]);
    });

    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    test.each([
        ['a BigInt', { id: BigInt(10) }],
        ['a cycle', cycle],
    ])('%s, which JSON cannot hold, fails only its own value', async (_name, value) => {
        const deferred = Deferred.from({ bad: Promise.resolve(value), good: Promise.resolve('fine') }, 1000)!;
        await deferred.all();
        expect(deferred.results()).toEqual({ bad: { error: TEXT }, good: { value: 'fine' } });
        const failed: string[] = [];
        deferred.onFailure((name) => failed.push(name));
        expect(failed).toEqual(['bad']);
    });

    test('a value that takes longer than the timeout counts as failed for good', async () => {
        let arrive!: (value: string) => void;
        const slow = new Promise<string>((resolve) => (arrive = resolve));
        const deferred = Deferred.from({ slow, quick: Promise.resolve(1) }, 20)!;
        const failures: string[] = [];
        deferred.onFailure((name, error) => failures.push(`${name}: ${(error as Error).message}`));
        await deferred.all();
        expect(deferred.results()).toEqual({ slow: { error: TEXT }, quick: { value: 1 } });
        expect(failures).toEqual([expect.stringMatching(/^slow: .*20 ms.*streamTimeout/)]);
        arrive('too late');
        await later(5, 0);
        expect(deferred.results().slow).toEqual({ error: TEXT });
    });

    test.each([Infinity, 2 ** 31])('%d ms is no limit (setTimeout would fire at once)', async (timeout) => {
        const deferred = Deferred.from({ a: later(30, 'a') }, timeout)!;
        await deferred.all();
        expect(deferred.results()).toEqual({ a: { value: 'a' } });
    });

    test('a listener hears of each value that the browser does not have yet', async () => {
        const arrive: Record<string, (value: number) => void> = {};
        const promise = (name: string): Promise<number> => new Promise((resolve) => (arrive[name] = resolve));
        const deferred = Deferred.from({ known: Promise.resolve(1), between: promise('between'), late: promise('late') }, 1000)!;
        await later(0, 0);
        const known = deferred.results();
        expect(known).toEqual({ known: { value: 1 }, between: null, late: null });
        arrive.between(2); // while the page is put together
        await later(0, 0);
        const seen: unknown[] = [];
        deferred.onSettled(known, (name, result) => seen.push([name, result]));
        expect(seen).toEqual([['between', { value: 2 }]]);
        arrive.late(3);
        await deferred.all();
        expect(seen).toEqual([['between', { value: 2 }], ['late', { value: 3 }]]);
    });

    test('when nobody waits any more, nothing is reported and nothing is left pending', async () => {
        const failures = jest.fn();
        const deferred = Deferred.from({ fails: later(5, 0).then(() => Promise.reject(new Error('x'))), hangs: new Promise(() => undefined) }, 20)!;
        deferred.onFailure(failures);
        deferred.abandon();
        await deferred.all();
        await later(40, 0);
        expect(failures).not.toHaveBeenCalled();
    });

    test('a failure nobody looks at does not end the process', () => {
        const dir = fs.mkdtempSync(path.join(__dirname, '.tmp-deferred-'));
        try {
            const file = path.join(dir, 'deferred.cjs');
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            require('esbuild').buildSync({ entryPoints: [path.resolve(__dirname, '../src/deferred.ts')], bundle: true, platform: 'node', outfile: file });
            const script = `
                const { Deferred } = require(${JSON.stringify(file)});
                const late = new Promise((_, reject) => setTimeout(reject, 20, new Error('late')));
                Deferred.from({ now: Promise.reject(new Error('now')), late }, 1000).promises();
                setTimeout(() => console.log('alive'), 60);`;
            const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
            expect({ out: run.stdout.trim(), status: run.status }).toEqual({ out: 'alive', status: 0 });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('settledPromise: a promise that can be read at once', () => {
    const show = (child: React.ReactElement): string => renderToString(React.createElement(React.Suspense, { fallback: 'waiting' }, child));
    const ErrorText = (): React.ReactElement => React.createElement('i', null, (useAsyncError() as Error).message);
    const awaited = (promise: Promise<unknown>): string =>
        show(React.createElement(Await as any, { resolve: promise, errorElement: React.createElement(ErrorText), children: (value: string) => React.createElement('b', null, value) }));

    test('by <Await>', () => {
        expect(awaited(settledPromise({ value: 'here' }))).toContain('<b>here</b>');
        expect(awaited(settledPromise({ error: 'not here' }))).toContain('<i>not here</i>');
    });

    // React 19
    const use = (React as unknown as { use?: (promise: Promise<unknown>) => string }).use;
    (use ? test : test.skip)('by use()', () => {
        const Reader = ({ promise }: { promise: Promise<unknown> }): React.ReactElement => React.createElement('b', null, use!(promise));
        expect(show(React.createElement(Reader, { promise: settledPromise({ value: 'here' }) }))).toContain('<b>here</b>');
    });

    test('by await', async () => {
        expect(await settledPromise({ value: [1] })).toEqual([1]);
        await expect(settledPromise({ error: 'not here' })).rejects.toThrow('not here');
    });
});
