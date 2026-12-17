import * as fs from 'fs';
import * as path from 'path';
import type { Request, Response, NextFunction } from 'express';
import type { KustoLog } from './types';

/**
 * Dev-only live reload: a Server-Sent Events stream the runtime listens to. It sends `reload`
 * after a successful rebuild, and `build-error` / `build-ok` to show and hide the error overlay.
 * Never mounted in production.
 */
export class DevReloadHub {
    private readonly clients = new Set<Response>();
    private lastError: string | null = null;
    private heartbeat: ReturnType<typeof setInterval> | null = null;

    /** Express middleware serving the event stream. */
    readonly handler = (req: Request, res: Response, next: NextFunction): void => {
        if (req.method !== 'GET') {
            next();
            return;
        }
        res.status(200);
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache, no-transform');
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no'); // nginx: don't buffer the stream
        res.flushHeaders?.();
        res.write('retry: 1000\n\n');
        if (this.lastError) this.write(res, 'build-error', this.lastError);
        this.clients.add(res);
        this.ensureHeartbeat();
        req.on('close', () => {
            this.clients.delete(res);
            if (this.clients.size === 0) this.stopHeartbeat();
        });
    };

    buildFailed(message: string): void {
        this.lastError = message;
        this.broadcast('build-error', message);
    }

    buildSucceeded(): void {
        const hadError = this.lastError !== null;
        this.lastError = null;
        if (hadError) this.broadcast('build-ok', '');
        this.broadcast('reload', '');
    }

    close(): void {
        this.stopHeartbeat();
        for (const res of this.clients) res.end();
        this.clients.clear();
    }

    private broadcast(event: string, data: string): void {
        for (const res of this.clients) this.write(res, event, data);
    }

    private write(res: Response, event: string, data: string): void {
        // Every line of a multi-line payload needs its own `data:` prefix.
        const body = data.split(/\r?\n/).map((line) => `data: ${line}`).join('\n');
        res.write(`event: ${event}\n${body}\n\n`);
    }

    private ensureHeartbeat(): void {
        if (this.heartbeat) return;
        // Comments keep proxies and idle timeouts from closing the stream.
        this.heartbeat = setInterval(() => {
            for (const res of this.clients) res.write(': ping\n\n');
        }, 25_000);
        this.heartbeat.unref?.();
    }

    private stopHeartbeat(): void {
        if (this.heartbeat) clearInterval(this.heartbeat);
        this.heartbeat = null;
    }
}

/** Editor/OS noise that must not trigger a rebuild. */
const IGNORED = /(^|[\\/])(\.[^\\/]*|node_modules)([\\/]|$)|~$|\.(swp|swx|tmp|crswap)$|^4913$/;

export interface WatchOptions {
    /** Directories to watch recursively. */
    dirs: string[];
    /** Extra single files (e.g. a Tailwind entry outside the pages dir). */
    files?: string[];
    /** Only changes to paths it accepts trigger a rebuild (absolute paths; default: all). */
    filter?: (absPath: string) => boolean;
    /** Called once per burst of changes (debounced), never concurrently with itself. */
    onChange: () => Promise<void>;
    log: KustoLog;
    debounceMs?: number;
}

/**
 * Watch the page sources and rebuild on change. Bursts of events (a save touches several files,
 * editors write temp files) collapse into one rebuild; a change during a rebuild queues exactly
 * one more. Watchers are `unref`ed so they never keep the process alive. Returns a closer.
 */
export function watchSources(opts: WatchOptions): () => void {
    const watchers: fs.FSWatcher[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let queued = false;

    const run = async (): Promise<void> => {
        if (running) {
            queued = true;
            return;
        }
        running = true;
        try {
            do {
                queued = false;
                await opts.onChange().catch((error) => opts.log.Error('[kusto-react] rebuild failed', { error }));
            } while (queued);
        } finally {
            running = false;
        }
    };

    const trigger = (base: string, isFile: boolean, filename: string | Buffer | null): void => {
        const name = filename ? filename.toString() : '';
        if (name && IGNORED.test(name)) return;
        if (opts.filter && (name || isFile) && !opts.filter(isFile ? base : path.resolve(base, name))) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            timer = null;
            void run();
        }, opts.debounceMs ?? 80);
        timer.unref?.();
    };

    const watch = (target: string, recursive: boolean, isFile = false): void => {
        try {
            const w = fs.watch(target, { recursive }, (_event, filename) => trigger(target, isFile, filename));
            w.on('error', (error) => opts.log.Warn(`[kusto-react] stopped watching ${target}`, { error }));
            w.unref();
            watchers.push(w);
        } catch (error) {
            if (recursive) {
                // Recursive fs.watch needs macOS/Windows or Node >= 20 on Linux.
                opts.log.Warn(`[kusto-react] recursive watch unavailable; watching only the top level of ${target}`, { error });
                watch(target, false);
            } else {
                opts.log.Warn(`[kusto-react] cannot watch ${target}; edit-and-reload is off`, { error });
            }
        }
    };

    const inside = (dir: string, p: string): boolean => {
        const rel = path.relative(dir, p);
        return !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const dirs = opts.dirs.filter((d) => fs.existsSync(d));
    // A directory nested in another watched one is already covered.
    for (const dir of dirs) if (!dirs.some((o) => o !== dir && inside(o, dir))) watch(dir, true);
    for (const file of opts.files ?? []) {
        if (!fs.existsSync(file)) continue;
        if (dirs.some((d) => inside(d, file))) continue; // already covered
        watch(file, false, true);
    }

    return () => {
        if (timer) clearTimeout(timer);
        for (const w of watchers) w.close();
    };
}

/** One-paragraph message for the browser overlay (esbuild errors carry file:line:column). */
export function formatBuildError(error: unknown): string {
    const errors = (error as { errors?: { text: string; location?: { file: string; line: number; column: number; lineText?: string } | null }[] })?.errors;
    if (Array.isArray(errors) && errors.length > 0) {
        return errors
            .map((e) => {
                const loc = e.location;
                if (!loc) return e.text;
                const where = `${loc.file}:${loc.line}:${loc.column + 1}`;
                return loc.lineText ? `${where}\n  ${e.text}\n\n    ${loc.lineText}` : `${where}\n  ${e.text}`;
            })
            .join('\n\n');
    }
    return error instanceof Error ? error.message : String(error);
}
