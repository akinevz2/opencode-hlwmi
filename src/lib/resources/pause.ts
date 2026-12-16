// src/lib/resources/pause.ts — the AGENTIC PAUSE as a resource
// (library level).
//
// Suspending enforces one thing: agents may not drive the WM. That
// pause is formulated here as a resource with OPERATIONS and
// LISTENERS — the CLI verbs and the daemon become thin shells over
// it, and every state transition is ANNOUNCED as a WM hook so any
// part of the codebase (or any process) can REACT without polling:
//
//   const pause = getPauseResource();
//   pause.onEngaged(({ operator, refcount }) => …);
//   pause.onLifted(({ mode }) => …);
//   await pause.engage("kine");          // the daemon's engage path
//   await pause.lift("unsuspend");       // resume/unsuspend/… paths
//   const s = await pause.state();       // the lock truth, once
//
// The hooks: `hlwmi_paused <owner> <refcount>` on engage/decrement,
// `hlwmi_lifted <mode>` on a full lift — the same stream any other
// process can subscribe to (herbstclient --wait is the bus).

import { acquire, decrement, release, readState, type LockState } from "../lock.js";
import { getHookStream } from "./hooks.js";

export interface PauseListeners {
    onEngaged?: (s: { operator: string; refcount: number }) => void;
    onStepDown?: (s: { refcount: number }) => void;
    onLifted?: (s: { mode: string }) => void;
    onRefusal?: (s: { argv: string; username: string }) => void;
}

class AgenticPause {
    private listeners: PauseListeners = {};
    private hooks = getHookStream();

    /** Attach listeners (idempotent per slot — the last wins). */
    on(listeners: PauseListeners): void {
        this.listeners = { ...this.listeners, ...listeners };
    }

    onEngaged(fn: NonNullable<PauseListeners["onEngaged"]>): void { this.on({ onEngaged: fn }); }
    onLifted(fn: NonNullable<PauseListeners["onLifted"]>): void { this.on({ onLifted: fn }); }
    onStepDown(fn: NonNullable<PauseListeners["onStepDown"]>): void { this.on({ onStepDown: fn }); }
    onRefusal(fn: NonNullable<PauseListeners["onRefusal"]>): void { this.on({ onRefusal: fn }); }

    /** Take/increment the pause (the daemon's engage). */
    async engage(operator: string): Promise<number> {
        const refcount = await acquire(operator);
        this.hooks.emit("hlwmi_paused", `operator:${operator}`, String(refcount));
        this.listeners.onEngaged?.({ operator, refcount });
        return refcount;
    }

    /** One step down (the focus path). */
    async stepDown(): Promise<number | null> {
        const left = await decrement();
        if (left !== null && left > 0) {
            this.hooks.emit("hlwmi_paused", "", String(left));
            this.listeners.onStepDown?.({ refcount: left });
        }
        return left;
    }

    /** A full lift (resume/unsuspend/focus-to-zero/signal). */
    async lift(mode: string): Promise<void> {
        await release();
        this.hooks.emit("hlwmi_lifted", mode);
        this.listeners.onLifted?.({ mode });
    }

    /** The lock truth, read once (never polled). */
    async state(): Promise<LockState> {
        return readState();
    }

    /** The refusal announcement (the §2 gate's listener surface). */
    announceRefusal(argv: string, username: string): void {
        this.listeners.onRefusal?.({ argv, username });
    }

    /** Await a lift announcement (the hook race; the event-driven
     *  replacement for polling the lock attr). */
    onceLifted(timeoutMs?: number) {
        return this.hooks.once("hlwmi_lifted", timeoutMs);
    }

    /** Await the daemon's readiness announcement. */
    onceReady(timeoutMs?: number) {
        return this.hooks.once("hlwmi_daemon_ready", timeoutMs);
    }
}

let singleton: AgenticPause | null = null;

export function getPauseResource(): AgenticPause {
    if (!singleton) singleton = new AgenticPause();
    return singleton;
}

export type { AgenticPause };
