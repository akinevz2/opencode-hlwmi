// src/lib/resources/pause-machine.ts — the AGENTIC PAUSE as a
// declarative state machine over the MESSAGE MONOID (v0.3.0: all
// state + procedural sequencing lives HERE — the verbs and the
// daemon ops are thin event fires).
//
//   states:   unlocked → engaged ⇄ focused → (lifted: unlocked)
//
//   events:   SUSPEND (operator, human-gated)
//             FOCUS    (operator: one refcount step)
//             RESUME   (lift, no session messaging)
//             UNSUSPEND(lift + continuation prompts)
//             SIGNAL   (the daemon's exit/kill signal path)
//
//   the transition TABLE is the data: { state, event } →
//   { messages: [named sequences], next } — each message is a MONOID
//   FOLD over its op sequence (lib/resources/monoid.ts); every
//   transition ANNOUNCES itself as a WM hook (hlwmi_state); a
//   missing transition or consumer THROWS.
//
//   instantiation RESOLVES the initial state from the lock itself
//   (a daemon born into a held lock starts at `engaged` — the adopt).

import { consumer, dispatch, hasConsumer } from "./handlers.js";
import { bindMessages, guard, type Op } from "./monoid.js";
import { getHookStream } from "./hooks.js";
import { ResolutionError } from "../soft.js";

export type PauseState = "unlocked" | "engaged"; // (F7: the focused state deleted — the refcount semantics live in the WM attr)
export type PauseEvent = "SUSPEND" | "FOCUS" | "RESUME" | "UNSUSPEND" | "SIGNAL";

export interface PauseContext {
    operator: string;
    /** the suspend's --ensure expression (run before the lock) */
    ensure?: string;
    /** resume's force (the dead locking pid escape) */
    force?: boolean;
}

/** The op context: the machine + the lock ops (the fold carries it). */
export interface PauseOpCtx {
    machine: PauseMachine;
    event: PauseEvent;
    operator: string;
    lock: {
        engage: (operator: string) => Promise<number>;
        stepDown: () => Promise<number | null>;
        release: () => Promise<void>;
        readState: () => Promise<{ locked: boolean; owner: string; refcount: number }>;
    };
    sup: {
        runSuspension: () => Promise<void>;
        notifyContinuation: () => Promise<void>;
        notifications: { cancelAll: () => void };
    };
}

interface Transition {
    messages: string[];
    next: PauseState;
}

const TRANSITIONS: Record<string, Transition> = {
    "unlocked:SUSPEND": { messages: ["pause:suspend"], next: "engaged" },
    "engaged:SUSPEND": { messages: ["pause:refuse"], next: "engaged" },
    "unlocked:FOCUS": { messages: [], next: "unlocked" },
    "engaged:FOCUS": { messages: ["pause:focus"], next: "engaged" },
    "unlocked:RESUME": { messages: [], next: "unlocked" },
    "engaged:RESUME": { messages: ["pause:recall"], next: "unlocked" },
    "unlocked:UNSUSPEND": { messages: [], next: "unlocked" },
    "engaged:UNSUSPEND": { messages: ["pause:recall", "pause:continuation"], next: "unlocked" },
    "engaged:SIGNAL": { messages: ["pause:recall"], next: "unlocked" },
    "unlocked:SIGNAL": { messages: [], next: "unlocked" },
};

export class PauseMachine {
    state: PauseState;
    private listeners = new Map<string, Set<(s: PauseState) => void>>();

    constructor(initial?: PauseState) {
        this.state = initial ?? "unlocked";
    }

    /** instantiate FROM THE LOCK (the adopt): the lock truth decides */
    static async fromLock(): Promise<PauseMachine> {
        const { readState } = await import("../lock.js");
        const s = await readState();
        return new PauseMachine(s.locked ? "engaged" : "unlocked");
    }

    /** fire an event: each named message is a monoid fold; a consumer
     *  may perform the transition itself via transitionTo() (the
     *  dynamic edges: focus → refcount 0 = unlocked); otherwise the
     *  static `next` applies. The state change announces itself as a
     *  WM hook. A missing transition throws. */
    async fire(event: PauseEvent, ctx: PauseOpCtx): Promise<PauseState> {
        const key = `${this.state}:${event}`;
        const transition = TRANSITIONS[key];
        if (!transition) {
            throw new ResolutionError(`no transition for '${key}' (the machine is '${this.state}')`);
        }
        const foldCtx: PauseOpCtx = { ...ctx, machine: this, event };
        for (const name of transition.messages) {
            if (!hasConsumer(name)) {
                throw new ResolutionError(`the transition '${key}' references an unbound message '${name}'`);
            }
            void await dispatch(name, foldCtx); // a message error propagates (the fold throws)
        }
        // the POST-FOLD RE-DERIVATION (F3/F5): the LOCK is the single
        // source of truth — the machine's state is re-asserted from it
        // after every fold (a partial fold can never desync the machine
        // from the WM: the next read is the truth)
        const { readState } = await import("../lock.js");
        const truth = await readState();
        const derived: PauseState = truth.locked ? "engaged" : "unlocked";
        this.transitionTo(derived, event);
        return this.state;
    }

    /** The state change (announced as a WM hook + the listeners). */
    transitionTo(next: PauseState, event?: PauseEvent): void {
        const before = this.state;
        if (next === before) return;
        this.state = next;
        getHookStream().emit("hlwmi_state", next, event ?? "TRANSITION");
        this.fireListeners(next);
    }

    onState(fn: (s: PauseState) => void): () => void {
        if (!this.listeners.has("state")) this.listeners.set("state", new Set());
        this.listeners.get("state")!.add(fn);
        return () => {
            this.listeners.get("state")?.delete(fn);
        };
    }

    private fireListeners(s: PauseState): void {
        for (const fn of this.listeners.get("state") ?? []) {
            try {
                fn(s);
            } catch (e) {
                console.error("pause-machine: listener error:", e);
            }
        }
    }
}

/** Bind the pause resource's MESSAGES — each message is a monoid fold
 *  over its op sequence (the sequences are the data):
 *
 *    pause:suspend       [assert-unlocked, run-suspension]
 *    pause:refuse        [throw already-suspended]
 *    pause:focus         [step-down, guard/lift-at-zero]
 *    pause:recall        [release, cancel-notifications]
 *    pause:continuation  [continuation-prompts]
 *    pause:no-op         []  (the identity fold) */
export function bindPauseMessages(
    sup: {
        runSuspension: () => Promise<void>;
        notifyContinuation: () => Promise<void>;
        notifications: { cancelAll: () => void };
    },
    lock: PauseOpCtx["lock"],
): void {
    const assertUnlocked: Op<PauseOpCtx> = guard(
        "the machine must be unlocked to suspend",
        (ctx) => ctx.machine.state === "unlocked",
    );
    const runSuspension: Op<PauseOpCtx> = async (ctx) => {
        await sup.runSuspension();
        return ctx;
    };
    const throwAlreadySuspended: Op<PauseOpCtx> = async (ctx) => {
        const s = await lock.readState();
        throw new ResolutionError(
            `already suspended — no need to suspend a suspended session (owner ${s.owner}, refcount ${s.refcount})`,
        );
    };
    const stepDown: Op<PauseOpCtx> = async (ctx) => {
        const left = await lock.stepDown();
        if (left === 0) {
            // the DYNAMIC edge: refcount 0 = unlocked — the FULL lift
            // sequence (F2: the notifications retire HERE too — the
            // R1 guard runs on every lifted edge)
            await lock.release();
            sup.notifications.cancelAll();
            ctx.machine.transitionTo("unlocked", ctx.event);
        }
        return ctx;
    };
    const release: Op<PauseOpCtx> = async (ctx) => {
        await lock.release();
        return ctx;
    };
    const cancelNotifications: Op<PauseOpCtx> = async (ctx) => {
        sup.notifications.cancelAll();
        return ctx;
    };
    const continuationPrompts: Op<PauseOpCtx> = async (ctx) => {
        await sup.notifyContinuation();
        return ctx;
    };

    bindMessages<PauseOpCtx>("pause", {
        "pause:suspend": [assertUnlocked, runSuspension],
        "pause:refuse": [throwAlreadySuspended],
        "pause:focus": [stepDown],
        "pause:recall": [release, cancelNotifications],
        "pause:continuation": [continuationPrompts],
        "pause:no-op": [],
    });
}

/** The daemon's machine host: instantiate from the lock, bind the
 *  messages, wire the state listeners. The SUSPEND event is always
 *  FIRED (by the CLI via the socket) — the daemon never auto-suspends
 *  at birth (the adopt is just the machine's initial state). */
export async function hostPauseMachine(sup: {
    operator: string;
    runSuspension: () => Promise<void>;
    notifyContinuation: () => Promise<void>;
    notifications: { cancelAll: () => void };
    onLifted: (mode: string) => void;
}): Promise<PauseMachine> {
    const machine = await PauseMachine.fromLock();
    const { engage, stepDown, release, readState } = await import("../lock.js");
    const lock: PauseOpCtx["lock"] = {
        engage,
        stepDown,
        release,
        readState: async () => {
            const s = await readState();
            return { locked: s.locked, owner: s.owner, refcount: s.refcount };
        },
    };
    bindPauseMessages(sup, lock);
    machine.onState((s) => {
        if (s === "unlocked") sup.onLifted("machine");
    });
    return machine;
}
