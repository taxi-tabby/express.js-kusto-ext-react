/** Promises that are already settled, for the server renderer and the browser. Must stay dependency-free. */
import type { DeferredResult } from './constants';

/**
 * A promise for a value that is there already. Unlike `Promise.resolve(value)` it can be read while
 * rendering, without showing the fallback first: React's `use()` looks at `status`, react-router's
 * `<Await>` at `_tracked`.
 */
export function settledPromise(result: DeferredResult): Promise<unknown> {
    if (result.error !== undefined) {
        const error = new Error(result.error);
        const failed = Promise.reject(error);
        failed.catch(() => undefined); // the page may never look at it
        return Object.assign(failed, { status: 'rejected', reason: error, _tracked: true, _error: error });
    }
    const { value } = result;
    return Object.assign(Promise.resolve(value), { status: 'fulfilled', value, _tracked: true, _data: value });
}
