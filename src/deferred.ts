/** The promises among the props of a page: values the page is not held up for. */
import { LATE_ERROR, LONGEST_TIMEOUT } from './constants';
import type { DeferredResult } from './constants';
import { settledPromise } from './settled';

/** Call `expire` after `ms`. A longer time than timers can hold (`Infinity`) is no limit. */
export function timeLimit(ms: number, expire: () => void): NodeJS.Timeout | undefined {
    return ms <= LONGEST_TIMEOUT ? setTimeout(expire, Math.max(0, ms)).unref() : undefined;
}

interface Entry {
    result: DeferredResult | null;
    /** Settles with `result`, never rejects. */
    settled: Promise<DeferredResult>;
    settle(result: DeferredResult): void;
}

/** Also a query object that starts when somebody waits for it (Prisma, Knex). */
function isThenable(value: unknown): value is PromiseLike<unknown> {
    return !!value && typeof (value as { then?: unknown }).then === 'function';
}

/** What the browser will read: the server must render from the same, or hydration finds a difference. */
function toResult(value: unknown): DeferredResult {
    const json = JSON.stringify(value);
    return json === undefined ? {} : { value: JSON.parse(json) };
}

export class Deferred {
    /** The props that are no promises. */
    readonly props: Record<string, unknown>;
    private readonly entries = new Map<string, Entry>();
    private readonly failures: [name: string, error: unknown][] = [];
    private readonly settledListeners: ((name: string, result: DeferredResult) => void)[] = [];
    private readonly failureListeners: ((name: string, error: unknown) => void)[] = [];
    private readonly timer: NodeJS.Timeout | undefined;

    /** `null` when no value of `props` is a promise. `timeout` in ms, see `streamTimeout`. */
    static from(props: Record<string, unknown>, timeout: number): Deferred | null {
        return Object.values(props).some(isThenable) ? new Deferred(props, timeout) : null;
    }

    private constructor(props: Record<string, unknown>, timeout: number) {
        const all = Object.entries(props);
        this.props = Object.fromEntries(all.filter(([, value]) => !isThenable(value)));
        for (const [name, value] of all) if (isThenable(value)) this.add(name, value);
        this.timer = timeLimit(timeout, () => {
            const missing = new Error(`[kusto-react] The value did not arrive within ${timeout} ms (streamTimeout).`);
            for (const [name, { result }] of this.entries) if (!result) this.fail(name, missing);
        });
    }

    private add(name: string, source: PromiseLike<unknown>): void {
        let settle!: Entry['settle'];
        const settled = new Promise<DeferredResult>((resolve) => (settle = resolve));
        this.entries.set(name, { result: null, settled, settle });
        Promise.resolve(source)
            .then(toResult)
            .then(
                (result) => this.settle(name, result),
                (error) => this.fail(name, error),
            );
    }

    private settle(name: string, result: DeferredResult): boolean {
        const entry = this.entries.get(name)!;
        if (entry.result) return false; // too late, see `timeout`
        entry.result = result;
        entry.settle(result);
        if (!this.waiting) clearTimeout(this.timer);
        for (const listener of this.settledListeners) listener(name, result);
        return true;
    }

    private fail(name: string, error: unknown): void {
        if (!this.settle(name, { error: LATE_ERROR })) return;
        this.failures.push([name, error]);
        for (const listener of this.failureListeners) listener(name, error);
    }

    /** A value is still to come. */
    get waiting(): boolean {
        return [...this.entries.values()].some((entry) => !entry.result);
    }

    /** What the browser gets; `null` for a value that is still to come. */
    results(): Record<string, DeferredResult | null> {
        return Object.fromEntries([...this.entries].map(([name, entry]) => [name, entry.result]));
    }

    /** The promises the page gets on the server. They settle with what the browser gets. */
    promises(): Record<string, Promise<unknown>> {
        const read = (entry: Entry): Promise<unknown> => {
            if (entry.result) return settledPromise(entry.result);
            const promise = entry.settled.then(({ value, error }) => {
                if (error !== undefined) throw new Error(error);
                return value;
            });
            promise.catch(() => undefined); // the page may never look at it
            return promise;
        };
        return Object.fromEntries([...this.entries].map(([name, entry]) => [name, read(entry)]));
    }

    /** What the browser gets, once every value is there or has failed. */
    async all(): Promise<Record<string, DeferredResult>> {
        return Object.fromEntries(await Promise.all([...this.entries].map(async ([name, entry]) => [name, await entry.settled])));
    }

    /** Hear of each value that is not in `known` (some {@link results}) yet, as soon as it settles. */
    onSettled(known: Record<string, DeferredResult | null>, listener: (name: string, result: DeferredResult) => void): void {
        for (const [name, { result }] of this.entries) if (result && !known[name]) listener(name, result);
        this.settledListeners.push(listener);
    }

    /** Hear of each value that fails, also of those that have failed already. */
    onFailure(listener: (name: string, error: unknown) => void): void {
        for (const [name, error] of this.failures) listener(name, error);
        this.failureListeners.push(listener);
    }

    /** Nobody waits for the page any more: end the wait for what is missing, without a report. */
    abandon(): void {
        for (const [name, { result }] of this.entries) if (!result) this.settle(name, { error: LATE_ERROR });
    }
}
