// src/lib/resources/hooks.ts — the herbstclient HOOK STREAM as a
// permissive resource API (library level).
//
// `herbstclient --wait` is hlwm's event source: a long-lived child
// printing one hook per line (tab-separated tokens). Exactly ONE
// stream child runs per process (the singleton); subscribers attach
// by hook name or "*" and detach by calling the returned unsubscriber.
// The stream is self-healing: an abnormal child exit respawns it with
// a capped backoff (an event-source outage is an event too —
// "stream-down"/"stream-up" — never a busy loop).
//
//   const stream = getHookStream();
//   const off = stream.subscribe("focus_changed", (e) => …);
//   stream.subscribe("*", (e) => …);            // every hook
//   await emitHook("hlwmi_daemon_ready", pid);  // the write side

import { recordCall } from "../trace.js";
import { soft } from "../soft.js";

export interface HookEvent {
    name: string;
    args: string[];
    raw: string;
}

type Handler = (e: HookEvent) => void;

const MAX_BACKOFF_MS = 8000;

class HookStream {
    private handlers = new Set<{ name: string; fn: Handler }>();
    private child: any = null;
    private starting: Promise<void> | null = null;
    private backoff = 500;
    private down = true;

    /** Subscribe; returns the unsubscriber. */
    subscribe(name: string, fn: Handler): () => void {
        const entry = { name, fn };
        this.handlers.add(entry);
        void this.ensureChild();
        return () => this.handlers.delete(entry);
    }

    /** The write side: emit a hook into the stream (every subscriber
     *  — including OTHER processes — sees it). */
    emit(name: string, ...args: string[]): void {
        void this.emitHook(name, ...args);
    }

    private async emitHook(name: string, ...args: string[]): Promise<void> {
        const bin = await resolveHc();
        if (!bin) return;
        recordCall(bin, ["emit_hook", name, ...args]);
        const proc = Bun.spawn([bin, "emit_hook", name, ...args], {
            stdin: "ignore", stdout: "ignore", stderr: "ignore",
        });
        await proc.exited;
    }

    /** The stream child (exactly one; respawn on abnormal exit). */
    private async ensureChild(): Promise<void> {
        if (this.child || this.starting) return;
        this.starting = this.startChild();
        await this.starting;
        this.starting = null;
    }

    private async startChild(): Promise<void> {
        const bin = await resolveHc();
        if (!bin) {
            this.down = true;
            return;
        }
        recordCall(bin, ["--wait"]);
        const proc = Bun.spawn([bin, "--wait"], {
            stdout: "pipe",
            stderr: "ignore",
            stdin: "ignore",
        });
        this.child = proc;
        this.down = false;
        this.dispatch({ name: "__stream_up", args: [], raw: "" });

        void (async () => {
            const reader = proc.stdout.getReader();
            const decoder = new TextDecoder();
            let buf = "";
            // the stream pump: each step is ONE awaited read (an
            // event); recursion instead of a loop construct (I8)
            const pump = async (): Promise<void> => {
                const { done, value } = await reader.read();
                if (done) return;
                buf += decoder.decode(value, { stream: true });
                let nl: number;
                while ((nl = buf.indexOf("\n")) !== -1) {
                    const line = buf.slice(0, nl).replace(/\n$/, "");
                    buf = buf.slice(nl + 1);
                    if (line === "") continue;
                    const [name, ...args] = line.split("\t");
                    this.dispatch({ name, args, raw: line });
                }
                await pump();
            };
            try {
                await pump();
            } catch (e) {
                soft("the stream died", e);
            }

            // the child exited: announce, then respawn with capped backoff
            this.child = null;
            this.down = true;
            this.dispatch({ name: "__stream_down", args: [], raw: "" });
            await Bun.sleep(this.backoff);
            this.backoff = Math.min(MAX_BACKOFF_MS, this.backoff * 2);
            if (this.handlers.size > 0) void this.ensureChild();
        })();
    }

    private dispatch(e: HookEvent): void {
        for (const h of this.handlers) {
            if (h.name === "*" || h.name === e.name) {
                try {
                    h.fn(e);
                } catch (err) {
                    console.error(`hooks: subscriber error (${e.name}):`, err);
                }
            }
        }
    }

    /** Await ONE hook occurrence (a name-filtered promise race). */
    once(name: string, timeoutMs?: number): Promise<HookEvent | null> {
        return new Promise((resolve) => {
            let off: (() => void) | null = null;
            const timer = timeoutMs
                ? setTimeout(() => { off?.(); resolve(null); }, timeoutMs)
                : null;
            off = this.subscribe(name, (e) => {
                if (timer) clearTimeout(timer);
                off?.();
                resolve(e);
            });
        });
    }
}

let singleton: HookStream | null = null;

export function getHookStream(): HookStream {
    if (!singleton) singleton = new HookStream();
    return singleton;
}

export async function emitHook(name: string, ...args: string[]): Promise<void> {
    await getHookStream().emit(name, ...args);
}

// the absolute herbstclient (the resolved utility, cached)
let hcBin: string | null = null;
async function resolveHc(): Promise<string | null> {
    if (hcBin) return hcBin;
    const { resolveUtility } = await import("../wm.js");
    hcBin = resolveUtility("herbstclient");
    return hcBin;
}

export type { HookStream };
