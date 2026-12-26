/** The browser's side of a page that arrives in pieces. */
import { LATE_ATTR, LATE_ERROR, LONGEST_TIMEOUT } from './constants';
import type { DeferredResult } from './constants';
import { settledPromise } from './settled';

type Promises = Record<string, Promise<unknown>>;

/** How much longer (ms) than the server waits for a value the browser waits for the next piece. */
const SLACK = 5000;

export interface LateValues {
    /** The deferred values. Those that have arrived can be read without showing a fallback. */
    promises(): Promises;
    /**
     * Hear that the rest of the document will not come, also when that is known already. The listener gets
     * new promises, since React looks at a part it waits for only when that gets something new. It is called
     * again when more comes after all.
     */
    onBroken(listener: (promises: Promises) => void): void;
    stop(): void;
}

/** Take the deferred values of a page out of the document as they arrive. `timeout`: see `BootData.stream`. */
export function receiveLate(deferred: Record<string, DeferredResult | null>, timeout: number | null | undefined): LateValues {
    const results = new Map(Object.entries(deferred));
    const waiting = new Map<string, (value: Promise<unknown>) => void>();
    let listener: ((promises: Promises) => void) | undefined;
    let complete = false;
    let broken = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const later = (name: string): Promise<unknown> => {
        const promise = new Promise<unknown>((resolve) => waiting.set(name, resolve));
        promise.catch(() => undefined); // the page may never look at it
        return promise;
    };
    const promises = (): Promises =>
        Object.fromEntries([...results].map(([name, result]) => [name, result ? settledPromise(result) : later(name)]));
    const settle = (name: string, result: DeferredResult): void => {
        results.set(name, result);
        waiting.get(name)?.(settledPromise(result));
    };
    const giveUp = (): void => {
        if (broken) return;
        broken = true;
        for (const [name, result] of results) if (!result) settle(name, { error: LATE_ERROR });
        listener?.(promises());
    };
    const read = (): void => {
        let news = false;
        // Not those inside the page: they may be part of what a visitor wrote.
        for (const element of Array.from(document.querySelectorAll(`body > template[${LATE_ATTR}]`))) {
            element.remove();
            try {
                const { name, ...result } = JSON.parse(element.getAttribute(LATE_ATTR)!);
                if (name === undefined) complete = true;
                else if (results.has(name)) {
                    settle(name, result);
                    news = true;
                }
            } catch {
                /* something between here and the server has changed it: the value is missing */
            }
        }
        if (broken && news) listener?.(promises()); // the connection was only slow
        // Chromium and WebKit have no event for a connection that dies, and `readyState` stays 'loading'.
        clearTimeout(timer);
        if (typeof timeout === 'number' && timeout + SLACK <= LONGEST_TIMEOUT) timer = setTimeout(giveUp, timeout + SLACK);
        if (complete) end();
    };
    const observer = new MutationObserver(read);
    const stop = (): void => {
        observer.disconnect();
        document.removeEventListener('readystatechange', parsed);
        clearTimeout(timer);
    };
    const end = (): void => {
        stop();
        if (!complete || [...results.values()].includes(null)) giveUp();
    };
    /** The document has ended, however it did. */
    const parsed = (): void => {
        read();
        end();
    };
    if (timeout !== undefined) {
        if (document.readyState === 'loading') {
            observer.observe(document.body, { childList: true });
            document.addEventListener('readystatechange', parsed);
            read();
        } else {
            parsed();
        }
    }

    return {
        promises,
        onBroken(heard) {
            listener = heard;
            if (broken) heard(promises());
        },
        stop,
    };
}

const TAKEOVER = ['wheel', 'touchmove', 'keydown', 'mousedown'];

/**
 * Go to a scroll position of a page that may not be long enough yet: again each time it has grown, until it
 * has arrived or the visitor does something. Returns a function that ends this.
 */
export function scrollWhileArriving(root: HTMLElement, [x, y]: [number, number]): () => void {
    const scroll = (): void => window.scrollTo(x, y);
    scroll();
    if (document.readyState !== 'loading' || typeof ResizeObserver === 'undefined') return () => undefined;
    const observer = new ResizeObserver(scroll);
    observer.observe(root);
    const stop = (): void => {
        observer.disconnect();
        document.removeEventListener('readystatechange', arrived);
        for (const type of TAKEOVER) window.removeEventListener(type, stop, true);
    };
    const arrived = (): unknown => setTimeout(stop, 1000); // React may put the last part in place a little later
    document.addEventListener('readystatechange', arrived);
    for (const type of TAKEOVER) window.addEventListener(type, stop, { capture: true, passive: true });
    return stop;
}
