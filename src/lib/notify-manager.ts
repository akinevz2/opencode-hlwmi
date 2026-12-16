// src/lib/notify-manager.ts — notifications as MANAGED OBJECTS
// (library style, exposed to other projects if needed).
//
// A ManagedNotification is a resolvable handle over ONE persistent
// agent-focus notification:
//
//   const notif = manager.arm({ sessionID, title, items });
//   const choice = await notif.result;   // the chosen item text,
//                                        // null on cancel/close
//   notif.cancel();                      // stop re-arming + retire
//   notif.recall();                      // re-show immediately
//   notif.replace(newItems);             // swap the action surface
//
// The daemon owns the manager. The re-entrancy contract: when the
// user picks an action, the one-shot callback resolves .result and
// the OWNER decides (act + re-arm or retire); on expiry (the
// blocking callback process exits without a selection) the promise
// resolves null and the owner re-arms. On lift, cancelAll() retires
// everything AND closes the dunst stack (the Mod-u recall).

import { spawnNotification, NOTIF_APP } from "./notify.js";
import { hcRaw } from "./wm.js";
import { soft } from "./soft.js";

export interface NotificationKey {
    kind: "session" | "engage";
    sessionID: string; // "" for the engage notification
}

export interface ArmOptions {
    key: NotificationKey;
    title: string;
    /** the dunst context menu items, one per line */
    items: string;
}

export class ManagedNotification {
    readonly key: NotificationKey;
    title: string;
    items: string;
    /** resolves with the chosen item text; null = cancelled/closed */
    readonly result: Promise<string | null>;
    pid = 0;
    armedAt = Date.now();
    generation: number;
    private _resolve!: (v: string | null) => void;
    private _cancelled = false;
    private _onExpired: (n: ManagedNotification) => void;
    private _onResolved: (n: ManagedNotification, item: string) => void;

    constructor(opts: ArmOptions, generation: number, hooks: {
        onExpired: (n: ManagedNotification) => void;
        onResolved: (n: ManagedNotification, item: string) => void;
    }) {
        this.key = opts.key;
        this.title = opts.title;
        this.items = opts.items;
        this.generation = generation;
        this._onExpired = hooks.onExpired;
        this._onResolved = hooks.onResolved;
        this.result = new Promise<string | null>((resolve) => { this._resolve = resolve; });
        this.spawn();
    }

    private spawn(): void {
        this.armedAt = Date.now();
        const proc = spawnNotification({
            summary: this.key.kind === "engage" ? "hlwm suspend engaged" : "hlwmi — agent interrupted",
            body: this.key.kind === "engage"
                ? "agentic instrumentation is paused; the window manager is locked to operator priority."
                : `${this.title || this.key.sessionID}\nintervention: the wm is locked to operator priority`,
            items: this.items,
            sessionID: this.key.sessionID,
        });
        this.pid = proc.pid;
        // the exit watcher: expiry (no selection) or the callback's
        // one-shot finishing — the owner decides what happens next
        void Promise.resolve(proc.exited).then(async () => {
            if (this._cancelled) return;
            await Bun.sleep(120); // let a racing reentrant callback land
            if (this._cancelled) return;
            this._onExpired(this);
        });
    }

    /** The one-shot callback landed: resolve with the chosen item. */
    resolveWith(item: string): void {
        if (this._cancelled) return;
        this._resolve(item);
        this._onResolved(this, item);
    }

    /** Stop the re-entrancy and retire the notification. */
    cancel(): void {
        this._cancelled = true;
        if (this.pid > 0) {
            try {
                process.kill(this.pid, "TERM");
            } catch (e) { soft("already gone", e); }
        }
        this._resolve(null);
    }

    /** Re-show immediately (a fresh blocking process, same surface). */
    recall(): void {
        if (this._cancelled) return;
        if (this.pid > 0) {
            try {
                process.kill(this.pid, "TERM");
            } catch (e) { soft("already gone", e); }
        }
        this.generation++;
        this.spawn();
    }

    /** Swap the action surface and re-show. */
    replace(items: string): void {
        this.items = items;
        this.recall();
    }
}

export class NotifyManager {
    private notifications = new Map<string, ManagedNotification>();
    private generations = new Map<string, number>();
    /** the last resolved item per key (the result ledger) */
    readonly results = new Map<string, string>();
    /** the event callbacks — ZERO polling: the daemon registers these
     *  once and reacts (dispatch on resolve, re-arm on expiry) */
    onResolved: (key: NotificationKey, item: string) => void = () => {};
    onExpired: (key: NotificationKey) => void = () => {};
    onAllCancelled: () => void = () => {};

    private keyOf(key: NotificationKey): string {
        return key.sessionID || key.kind;
    }

    arm(opts: ArmOptions): ManagedNotification {
        const k = this.keyOf(opts.key);
        // retire the previous handle (its exit watcher must not re-arm)
        const prev = this.notifications.get(k);
        if (prev) prev.cancel();
        const generation = (this.generations.get(k) ?? 0) + 1;
        this.generations.set(k, generation);
        const notif = new ManagedNotification(opts, generation, {
            onExpired: (n) => this._handleExpired(n),
            onResolved: (n, item) => this._handleResolved(n, item),
        });
        this.notifications.set(k, notif);
        return notif;
    }

    get(key: NotificationKey): ManagedNotification | undefined {
        return this.notifications.get(this.keyOf(key));
    }

    list(): ManagedNotification[] {
        return [...this.notifications.values()];
    }

    /** The one-shot callback landed (the socket's notif-action op):
     *  resolve the pending handle. */
    resolve(sessionID: string, item: string): boolean {
        const key: NotificationKey = sessionID ? { kind: "session", sessionID } : { kind: "engage", sessionID: "" };
        const notif = this.notifications.get(this.keyOf(key));
        if (!notif) return false;
        notif.resolveWith(item);
        return true;
    }

    private _handleExpired(n: ManagedNotification): void {
        // expiry: the OWNER reacts via the callback (re-arm) — no queue
        this.onExpired(n.key);
    }

    private _handleResolved(n: ManagedNotification, item: string): void {
        this.results.set(n.key.sessionID || n.key.kind, item);
        this.onResolved(n.key, item);
    }

    /** Cancel everything (the lift): stop the re-entrancy, kill the
     *  blocking processes, and CLOSE the dunst stack — the Mod-u
     *  recall (killing the blocker alone leaves the popup on screen). */
    cancelAll(): void {
        for (const n of this.notifications.values()) n.cancel();
        this.notifications.clear();
        hcRaw("dunstctl", ["close-all"]);
        this.onAllCancelled();
    }
}

export { NOTIF_APP };
