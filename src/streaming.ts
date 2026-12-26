/** A page sent in pieces: the shell at once, and each part that waits for data when it is ready. */
import { LATE_ERROR } from './constants';
import { timeLimit } from './deferred';
import type { Deferred } from './deferred';
import type { PageStream, PageStreamOptions } from './serverBundle';
import { LATE_END, renderLateData } from './shell';
import type { ShellHtml } from './shell';

/** Time (ms) a page has to show its missing values as errors, before the rendering is given up. */
const GRACE = 1000;

/** One page being rendered by React. */
export class PageRender {
    /** CSP nonce of React's inline scripts. */
    readonly nonce: string;
    /** Settles when the page can be shown, with a fallback for each part that waits. */
    readonly shell: Promise<void>;
    /** Resolves when no part is still to come. Never rejects. */
    readonly all: Promise<void>;
    private readonly stream: PageStream;
    private readonly timer: NodeJS.Timeout | undefined;
    private readonly failures: unknown[] = [];
    private readonly listeners: ((error: unknown) => void)[] = [];
    private rejectShell!: (error: unknown) => void;
    private resolveAll!: () => void;
    private shellReady = false;
    private stopped = false;
    private rendered = false;

    /** `start` begins the render (`streamPage`) and may throw. `timeout` in ms, see `streamTimeout`. */
    constructor(start: (options: PageStreamOptions) => PageStream, { nonce, timeout }: { nonce: string; timeout: number }) {
        this.nonce = nonce;
        let resolveShell!: () => void;
        this.shell = new Promise((resolve, reject) => {
            resolveShell = resolve;
            this.rejectShell = reject;
        });
        this.shell.catch(() => undefined); // the caller may have stopped waiting
        this.all = new Promise((resolve) => (this.resolveAll = resolve));
        this.stream = start({
            nonce,
            // React moves big parts behind the page, even finished ones, and puts them back with a script.
            progressiveChunkSize: Infinity,
            onShellReady: () => {
                this.shellReady = true;
                for (const error of this.failures) this.report(error);
                resolveShell();
            },
            onShellError: (error) => this.end(error),
            onAllReady: () => {
                this.rendered = true;
                this.end();
            },
            onError: (error) => this.fail(error),
        });
        this.timer = timeLimit(timeout + GRACE, () => {
            const error = new Error(`[kusto-react] The page was not complete ${timeout + GRACE} ms after its start (streamTimeout).`);
            if (this.shellReady) this.fail(error);
            this.abort(error);
        });
    }

    /** Every part is rendered (or has failed): the page can be sent whole. */
    get complete(): boolean {
        return this.rendered;
    }

    /** The markup of a {@link complete} page. */
    markup(): string {
        const chunks: Buffer[] = [];
        this.stream.pipe({
            write: (chunk: string) => chunks.push(Buffer.from(chunk)) > 0,
            end: () => undefined,
            on: () => undefined,
        });
        return Buffer.concat(chunks).toString();
    }

    /** Send the markup to `destination`, each part as soon as it is ready. */
    pipe(destination: PageDestination): void {
        this.stream.pipe(destination);
    }

    /**
     * Hear of the parts that failed, also of earlier ones. The browser renders them. Not of deferred
     * values, which report their failures themselves, and not of a page without a shell.
     */
    onFailure(listener: (error: unknown) => void): void {
        if (this.shellReady) for (const error of this.failures) listener(error);
        this.listeners.push(listener);
    }

    /** Nobody waits for the page any more. */
    stop(): void {
        this.abort(new Error('[kusto-react] The visitor left.'));
    }

    private abort(reason: Error): void {
        if (this.stopped || this.rendered) return;
        this.stopped = true;
        this.stream.abort(reason);
        this.end(reason);
    }

    private end(shellError?: unknown): void {
        clearTimeout(this.timer);
        this.rejectShell(shellError); // no effect when the shell is there
        this.resolveAll();
    }

    private fail(error: unknown): void {
        if (this.stopped || (error instanceof Error && error.message === LATE_ERROR)) return;
        this.failures.push(error);
        if (this.shellReady) this.report(error);
    }

    private report(error: unknown): void {
        for (const listener of this.listeners) listener(error);
    }
}

/** What React writes the page to. */
interface PageDestination {
    write(chunk: string | Uint8Array): boolean;
    end(): void;
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    destroy(error?: unknown): void;
    flush(): void;
}

/**
 * Send a page whose shell is ready: the shell, then the late values and the parts made of them. Resolves
 * when the response is over, also because the visitor left.
 */
export function sendInPieces(res: any, render: PageRender, html: ShellHtml, deferred: Deferred | null): Promise<void> {
    return new Promise((resolve) => {
        let open = true; // false: nothing may be written any more
        let startSent = false; // the shell, the runtime and the values that were there
        let markupSent = false;
        let whole = true;
        const flush = (): void => res.flush?.(); // of the `compression` middleware
        const endWhenDone = (): void => {
            if (!open || !startSent || !markupSent || deferred?.waiting) return;
            open = false;
            res.end((whole ? LATE_END : '') + html.end);
        };
        const markupEnds = (): void => {
            markupSent = true;
            endWhenDone();
        };
        // Before the listeners that end the work: React and the values would write once more.
        res.prependOnceListener('close', () => {
            open = false;
            resolve();
        });

        res.write(html.start);
        // React writes the shell now and the parts later, through the same queue as the values below.
        render.pipe({
            write: (chunk) => open && res.write(chunk),
            end: markupEnds,
            destroy: () => {
                whole = false;
                markupEnds();
            },
            on: (event, listener) => res.on(event, listener),
            flush,
        });
        res.write(html.rest);
        // A part is rendered after this, so its values are always there before it.
        deferred?.onSettled(html.deferred ?? {}, (name, result) => {
            if (!open) return;
            res.write(renderLateData(name, result));
            flush();
            endWhenDone();
        });
        flush();
        startSent = true;
        endWhenDone();
    });
}

/**
 * Programs that read pages without waiting or without scripts: search engines and the link previews of
 * messengers. The word "bot" is also in the name of CUBOT phones.
 */
const CRAWLERS =
    /(?<!cu)bot|crawl|spider|slurp|archiver|preview|yeti\/|daum(oa)?\/|facebookexternalhit|meta-external|kakaotalk-scrap|whatsapp|embedly|google-inspectiontool|mediapartners/i;

/** The request comes from a program that needs the whole page at once. */
export function isCrawler(req: any): boolean {
    return CRAWLERS.test(req.get?.('user-agent') ?? '');
}
