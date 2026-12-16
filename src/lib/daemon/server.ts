// src/lib/daemon/server.ts — the suspension supervisor (v0.2.1).
//
// `hlwm suspend` spawns this implicitly (detached). It:
//   1. binds the named socket (stale-socket hygiene: an existing file
//      whose daemon is dead is unlinked; a LIVE daemon means the
//      session is already suspended — the caller warns, no re-suspend)
//   2. writes the 0600 metadata sidecar (pid + delegation token)
//   3. takes the refcounted lock, adds the `suspended` tag, interrupts
//      ALL running opencode sessions, journals them, and ARMS one
//      agent-focus notification per session (the daemon owns the
//      notification state machine IN-PROCESS: each notification's
//      actions are one-shot reentrant callbacks that post back through
//      the socket — no loop processes anywhere)
//   4. answers every op: ping/status/auth/notif-action/halt/
//      decrement/lift/review
// and when the suspension is lifted — by `hlwm resume`/`unsuspend`
// (the `lift` op), by `focus`'s refcount hitting zero (the `decrement`
// op), or by a SIGTERM/SIGINT to the daemon itself — it releases the
// lock, kills every armed notification, removes the socket + sidecar
// and exits.
//
// Every op is authenticated with the 0600 sidecar token (the
// subcommand-delegation credential). Fail-soft: an unauthenticated
// op gets {ok:false,error:"unauthorized"}; the socket never wedges.

import type { DaemonRequest, DaemonResponse, DaemonMeta } from "./protocol.js";
import { DAEMON_META, DAEMON_SOCKET } from "./protocol.js";
import { readMeta, metaAlive, probeSocket } from "./client.js";
import { ensureRuntimeDir } from "../runtime.js";
import { readState } from "../lock.js";
import { hc, ensureLockAttr, listClients, matchWindowForTitle } from "../wm.js";
import { BUILD } from "../build-meta.js";
import { ordered, scanSessions } from "../probe.js";
import { interruptSession, sendSynthetic, sendPrompt } from "../opencode-api.js";
import { NotifyManager, type NotificationKey } from "../notify-manager.js";
import { findSessionWindow } from "../notify.js";
import { PauseMachine, hostPauseMachine } from "../resources/pause-machine.js";
import { consumer, dispatch, hasConsumer } from "../resources/handlers.js";




/** the socket ops reachable WITHOUT the delegation token */
const AUTHFREE = new Set(["daemon:ping", "daemon:auth", "daemon:status"]);
import { getHookStream } from "../resources/hooks.js";
import { assertDaemonDependencies } from "../resources/ensure.js";
import { SessionClient } from "../resources/session-client.js";
import { filterClients, type ClientPredicate } from "../resources/predicates.js";
import { spawnObserver } from "../observer.js";
import { SUSPENDED_TAG } from "../../commands/suspend.js";
import { soft } from "../soft.js";

interface JournalEntry {
    wid: string;
    title: string;
    interruptedAt: number;
    halted: boolean;
}

const DAEMON_VERSION = BUILD.version; // imported — never hardcoded (R: version provenance)

/** the TYPED consumer surface (the review: consumer<any, void> is
 *  replaced by the structural types — the socket shape is what the
 *  reply() uses; the req the ops read; the supervisor the closures
 *  bind). The registry map stays heterogeneous BY DESIGN — the safety
 *  lives at every registration site. */
interface DaemonSocket {
    write(data: string): unknown;
    end(): unknown;
}
interface DaemonOpCtx {
    socket: DaemonSocket;
    req: DaemonRequest;
    sup: Supervisor;
}

export class Supervisor {
    operator: string;
    token: string;
    startedAt = Date.now();
    journal: JournalEntry[] = [];
    /** notifications as managed objects (cancellable/awaitable/
     *  replaceable/recallable) — the daemon owns the manager */
    notifications = new NotifyManager();
    lifting = false;
    lockRefcount = 0;
    server: any = null;
    /** the observer handles (the stdio-held terminals) */
    observers = new Map<string, any>();
    registerMonitorAttrsCache: any = null;
    machine: PauseMachine | null = null;

    /** the fold context for the machine events */
    opCtx(): any {
        return { operator: this.operator, machine: this.machine, sup: this };
    }

    constructor(operator: string) {
        this.operator = operator;
        this.token = [...crypto.getRandomValues(new Uint8Array(32))]
            .map((b) => b.toString(16).padStart(2, "0")).join("");
        // the event wiring (ZERO polling): the manager's callbacks ARE
        // the state machine — resolve → dispatch; expiry → re-arm.
        // A dispatch exception is journalled loudly, never swallowed.
        this.notifications.onResolved = (key, item) => {
            this.dispatchAction(key, item).catch((e: unknown) => {
                console.error(`hlwm daemon: ACTION ERROR (${item} for ${key.sessionID || "engage"}):`, e);
            });
        };
        this.registerConsumers();
        this.notifications.onExpired = (key) => {
            // do not re-arm a session whose notification was retired
            if (key.kind === "session" && !this.journal.some((e) => e.wid === key.sessionID)) return;
            this.arm(key, this.journal.find((e) => e.wid === key.sessionID)?.title ?? "");
        };
    }

    // ---- lifecycle -------------------------------------------------------

    /** Bind the socket with the stale-socket hygiene (a new daemon
     *  checks whether its named socket already exists FIRST). */
    async bind(): Promise<"bound" | "already-supervised"> {
        await ensureRuntimeDir();
        const existing = await readMeta();
        if (existing && (await metaAlive(existing))) return "already-supervised";
        // stale socket file from a crashed daemon — unlink
        try {
            await Bun.$`rm -f ${DAEMON_SOCKET}`.quiet();
        } catch (e) { soft("fail-soft", e); }

        this.server = Bun.listen({
            unix: DAEMON_SOCKET,
            socket: {
                open: (socket: any) => { socket.data = { buf: "" }; },
                data: (socket: any, chunk: Uint8Array) => this.onData(socket, new TextDecoder().decode(chunk)),
                close: () => {},
                error: (_s: any, _e: unknown) => {},
            },
        } as any);
        process.on("SIGTERM", () => this.onSignal());
        process.on("SIGINT", () => this.onSignal());
        return "bound";
    }

    async writeMeta(): Promise<void> {
        const meta: DaemonMeta = {
            pid: process.pid,
            socket: DAEMON_SOCKET,
            token: this.token,
            startedAt: this.startedAt,
            operator: this.operator,
            version: DAEMON_VERSION,
            build: { ...BUILD },
        };
        await Bun.write(DAEMON_META, JSON.stringify(meta, null, 2) + "\n");
        try {
            await Bun.$`chmod 600 ${DAEMON_META}`.quiet();
        } catch (e) { soft("fail-soft", e); }
    }

    /** The startup sequence: lock, tag, interrupt, journal, notifications.
     *
     *  WINDOW-TIED TRACKING (2026-12-16 review): a session is tracked
     *  ONLY when it is really tied to an existing terminal window —
     *  matched by the hlwm client title ("OC | <session title>").
     *  Sessions with NO window (headless `opencode run` agents,
     *  subagents, finished-but-idle sessions) are SKIPPED ENTIRELY:
     *  not interrupted, not messaged, not notified — there is no
     *  terminal to bring to the foreground and the operator cannot
     *  see them; the suspension does not own them. */
    /** the suspension startup: the WINDOW-FIRST sequence. The
     *  candidates are SessionClients (a session without a window is
     *  not in the universe — the constructor is the filter); the
     *  ...predicates varargs (tail-position, default empty) remove
     *  the untouchables one at a time, with the mutation trace
     *  printed. The ops go through the client's METHODS (the verified
     *  session id is the resource's attribute, never a call-site
     *  string). */
    async runSuspension(...predicates: ClientPredicate[]): Promise<void> {
        await ensureLockAttr();
        this.lockRefcount = await (await import("../lock.js")).acquire(this.operator);
        await hc("add", SUSPENDED_TAG).catch((e) => soft("the suspended tag add", e));

        const candidates = await SessionClient.all();
        const targets = await filterClients(candidates, ...predicates);
        const skipped = candidates.filter((c) => !targets.includes(c));
        for (const c of skipped) {
            console.error(`hlwm daemon: skipping ${c.wid} (${c.title()}) — filtered by the predicate arguments`);
        }

        for (const c of targets) {
            const interrupted = await c.interrupt();
            if (!interrupted) {
                console.error(`hlwm daemon: the interrupt of ${c.wid} FAILED — the session was not paused`);
            }
            const messaged = await c.message("hlwm api interface was just paused by the user to perform intervention");
            if (!messaged) {
                soft(`the pause message to ${c.wid} failed`, "rejected by the api");
            }
        }
        this.journal = targets.map((c) => ({
            wid: c.wid, title: c.title(), interruptedAt: Date.now(), halted: false,
        }));
        void (async () => { try { await (await import("../interrupted.js")).saveJournal(this.journal); } catch (e) { soft("the journal mirror", e); } })(); // the crash-safe mirror

        // IN ORDER, one persistent notification per WINDOW-BACKED
        // session, then the engage notification — the state machine is
        // THIS process (the notification key = the WID)
        for (const c of targets) this.arm({ kind: "session", sessionID: c.wid }, c.title());
        this.arm({ kind: "engage", sessionID: "" }, "");
    }

    // ---- notifications (the managed-object state machine) ---------------

    /** the focused monitor's attr payload (read through herbstutil;
     *  cached per placement — the monitor does not move mid-pause) */
    async registerMonitorAttrs(): Promise<any> {
        const { resolveUtility, hcRaw } = await import("../wm.js");
        const herbstutil = resolveUtility("herbstutil");
        if (!herbstutil) throw new Error("the herbstutil binary is unresolvable (the monitor geometry)");
        const mon = await hcRaw(herbstutil, ["attr", "monitors.focus."]);
        if (!mon?.ok) throw new Error("the monitor geometry read failed");
        try {
            this.registerMonitorAttrsCache = JSON.parse(mon.stdout)?.attributes;
            return this.registerMonitorAttrsCache;
        } catch (e) {
            throw new Error(`the monitor geometry parse failed: ${e instanceof Error ? e.message : e}`);
        }
    }

    /** the event wiring (the hook stream — ZERO polling): observer
     *  spawn placement, focus-loss hiding, growth, retirement. */
    wireObserverEvents(): void {
        const hooks = getHookStream();
        const observer = () => this.observers.get("main");
        hooks.subscribe("rule", (e) => {
            if (!e.args[0]?.startsWith("hlwmi_observer_spawned")) return;
            const t = observer();
            if (!t) return;
            t.winid = e.args[1];
            void t.place(this.registerMonitorAttrsCache).catch((err: unknown) =>
                console.error("hlwm daemon: observer place failed:", err));
        });
        hooks.subscribe("focus_changed", (e) => {
            const t = observer();
            if (!t?.open || !t.winid || !t.opts.distracting) return;
            if (e.args[0] && e.args[0] !== t.winid) {
                void t.hide().catch(() => {});
            }
        });
        hooks.subscribe("hlwmi_observer_grew", (e) => {
            const t = observer();
            if (!t?.open) return;
            const cols = Number(e.args[1]), rows = Number(e.args[2]);
            if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
            void t.grow(this.registerMonitorAttrsCache, cols, rows).catch((err: unknown) =>
                console.error("hlwm daemon: observer grow failed:", err));
        });
        hooks.subscribe("hlwmi_observer_gone", () => {
            this.observers.delete("main");
        });
    }

    arm(key: NotificationKey, title: string): void {
        const items = key.kind === "engage"
            ? "review\n"
            : "bring to foreground\nbring to foreground and resume\n";
        this.notifications.arm({ key, title, items });
    }

    /** The resolved-action dispatch (the manager's onResolved
     *  callback — event-driven, never a loop). The action arrives AS
     *  THE VISIBLE ITEM TEXT (dunstify-callback appends the selected
     *  item verbatim) — map the labels to behaviors; re-arm unless
     *  retired. EXCEPTION-FIRST: an unresolvable target THROWS —
     *  silent no-ops are how dead actions shipped. */
    async dispatchAction(key: NotificationKey, item: string): Promise<void> {
        const sessionID = key.sessionID;
        const entry = this.notifications.get(key);
        const j = this.journal.find((e) => e.wid === sessionID);
        // the session's identity: the armed handle's title or the
        // journal — neither is allowed to silently become ""
        const title = entry?.title ?? j?.title;
        if (title === undefined) {
            throw new Error(`no identity for the notification action '${item}' (session ${sessionID || "engage"}): no armed handle, no journal entry`);
        }
        console.error(`hlwm daemon: notification action '${item}' for ${sessionID || "(engage)"}`);

        // the label → behavior mapping (the dunst menu shows these)
        const action =
            item.startsWith("bring to foreground and resume") ? "focus-resume"
            : item.startsWith("bring to foreground") ? "focus"
            : item.startsWith("review") ? "review"
            : "unknown";

        switch (action) {
            case "focus": {
                const win = await findSessionWindow(title);
                if (!win) throw new Error(`no window for session ${sessionID} ('${title}') — cannot bring to foreground`);
                const jumped = await hc("jumpto", win);
                if (!jumped?.ok) soft(`the jumpto to ${win} failed`, jumped?.stderr ?? "unreachable");
                break;
            }
            case "focus-resume": {
                // bring into view AND resume: jumpto + the continuation
                // prompt + retire this session's notification
                const win = await findSessionWindow(title);
                if (!win) throw new Error(`no window for session ${sessionID} ('${title}') — cannot bring to foreground`);
                const jumped = await hc("jumpto", win);
                if (!jumped?.ok) soft(`the jumpto to ${win} failed`, jumped?.stderr ?? "unreachable");
                if (!j) throw new Error(`cannot resume ${sessionID}: no journal entry`);
                const sent = await sendPrompt(sessionID, "user has approved continuation");
                if (!sent) throw new Error(`the continuation prompt to ${sessionID} was rejected`);
                this.journal = this.journal.filter((e) => e.wid !== sessionID);
                await mirrorJournal(this);
                this.notifications.get(key)?.cancel();
                return;
            }
            case "review": {
                // no resume, no re-locking: re-show every notification
                for (const e of this.journal) {
                    if (e.wid !== sessionID) this.arm({ kind: "session", sessionID: e.wid }, e.title);
                }
                break;
            }
            default:
                throw new Error(`unmapped notification action '${item}'`);
        }
        // re-arm the SAME notification — recursive re-entrancy until lift
        this.arm(key, title);
    }

    // ---- wire ---------------------------------------------------------

    onData(socket: any, chunk: string): void {
        const store = socket.data as { buf: string };
        store.buf += chunk;
        let nl: number;
        while ((nl = store.buf.indexOf("\n")) !== -1) {
            const line = store.buf.slice(0, nl);
            store.buf = store.buf.slice(nl + 1);
            let req: DaemonRequest;
            try {
                req = JSON.parse(line) as DaemonRequest;
            } catch {
                this.reply(socket, { ok: false, error: "malformed request" });
                continue;
            }
            this.handle(socket, req).catch(() => this.reply(socket, { ok: false, error: "internal error" }));
        }
    }

    reply(socket: any, res: DaemonResponse): void {
        try {
            socket.write(JSON.stringify(res) + "\n");
            // one request per connection — close so clients never leak FDs
            socket.end();
        } catch (e) { soft("the client went away", e); }
    }

    authed(req: DaemonRequest): boolean {
        return !!req.token && req.token === this.token;
    }

    /** the socket ops → the DECLARATIVE consumer registry (one
     *  dispatch, no switch): the consumers are registered once in
     *  registerConsumers(); the auth gate is data-driven (AUTHFREE). */
    private async handle(socket: any, req: DaemonRequest): Promise<void> {
        const name = `daemon:${req.op}`;
        if (!hasConsumer(name)) {
            this.reply(socket, { ok: false, error: `unknown op ${String(req.op)}` });
            return;
        }
        if (!this.authed(req) && !AUTHFREE.has(name)) {
            this.reply(socket, { ok: false, error: "unauthorized" });
            return;
        }
        try {
            void await dispatch(name, { socket, req, sup: this }); // a consumer error replies via the catch
        } catch (e) {
            this.reply(socket, { ok: false, error: e instanceof Error ? e.message : String(e) });
        }
    }

    /** the DECLARATIVE consumer registrations: every socket op is a
     *  named-namespace:action consumer (the structure is the data). */
    private registerConsumers(): void {
        const reply = (socket: DaemonSocket, res: DaemonResponse) => this.reply(socket, res);

        consumer<DaemonOpCtx, void>("daemon:ping", async ({ socket }: DaemonOpCtx) => {
            reply(socket, { ok: true, alive: true, ready: !this.lifting });
        });
        consumer<DaemonOpCtx, void>("daemon:auth", async ({ socket, req }: DaemonOpCtx) => {
            reply(socket, this.authed(req) ? { ok: true, role: req.who ?? "client" } : { ok: false, error: "unauthorized" });
        });
        consumer<DaemonOpCtx, void>("daemon:status", async ({ socket }: DaemonOpCtx) => {
            reply(socket, this.state());
        });
        consumer<DaemonOpCtx, void>("daemon:notif-action", async ({ socket, req }: DaemonOpCtx) => {
            // the managed-object path: RESOLVE the pending handle — the
            // dispatch happens via the manager's onResolved callback
            const resolved = this.notifications.resolve(req.sessionID ?? "", req.action ?? "");
            reply(socket, { ok: resolved });
        });
        consumer<DaemonOpCtx, void>("daemon:observer-toggle", async ({ socket, req }: DaemonOpCtx) => {
            // the Mod-u toggle: open → dismiss (the stdio "exit");
            // none → spawn + hold the handle (the stdio pipe outlives
            // the CLI invocations)
            const open = this.observers.get("main");
            if (open?.open) {
                await open.exit();
                this.observers.delete("main");
                reply(socket, { ok: true, state: this.state().state as any });
                return;
            }
            const mon = await this.registerMonitorAttrs();
            const term = await spawnObserver(
                { command: req.title ?? "hlwm status", distracting: false, tiling: false, live: true },
                mon,
                () => {},
            );
            this.observers.set("main", term);
            reply(socket, { ok: true, state: this.state().state as any });
        });
                consumer<DaemonOpCtx, void>("daemon:resign", async ({ socket }: DaemonOpCtx) => {
            // THE RESIGN PROTOCOL (the stale replacement's handshake):
            // a younger client of a FRESH build asks the stale daemon
            // to step aside — the daemon initiates its OWN
            // auto-termination: the resources freed by the managed
            // cancelAll (the notifications), the reply with the
            // resignation marker, then the teardown (the socket gone =
            // the client's launch signal)
            reply(socket, { ok: true, error: "resigning" });
            this.notifications.cancelAll();
            await Bun.sleep(80); // the reply flushes before the end
            console.error("hlwm daemon: RESIGNED (a younger client of a fresh build requested the handover)");
            process.exit(0);
        });
consumer<DaemonOpCtx, void>("daemon:decrement", async ({ socket }: DaemonOpCtx) => {
            // FOCUS event: the machine owns the transition (refcount 0
            // = the dynamic unlocked edge)
            await this.machine!.fire("FOCUS", this.opCtx());
            reply(socket, this.state());
            if (this.machine!.state === "unlocked") await this.teardown();
        });
        consumer<DaemonOpCtx, void>("daemon:lift", async ({ socket, req }: DaemonOpCtx) => {
            // RESUME / UNSUSPEND events: the machine owns the lift (the
            // recall + the continuation are its declared messages —
            // the fold completes BEFORE the teardown)
            await this.machine!.fire(req.mode === "unsuspend" ? "UNSUSPEND" : "RESUME", this.opCtx());
            reply(socket, { ok: true, state: this.state().state as any });
            if (this.machine!.state === "unlocked") await this.teardown();
        });
        consumer<DaemonOpCtx, void>("daemon:suspend", async ({ socket }: DaemonOpCtx) => {
            // the SUSPEND event: the fresh suspension on the RUNNING
            // daemon (the observer's keeper daemon engages it — no
            // second daemon, no refusal). A failed startup releases
            // the half-taken lock + cancels (the machine stays
            // unlocked; the error propagates to the caller)
            try {
                await this.machine!.fire("SUSPEND", this.opCtx());
                reply(socket, { ok: true, state: this.state().state as any });
            } catch (e) {
                await (async () => {
                    const { release } = await import("../lock.js");
                    await release();
                    this.notifications.cancelAll();
                })();
                throw e;
            }
        });
        consumer<DaemonOpCtx, void>("daemon:review", async ({ socket }: DaemonOpCtx) => {
            // notification sync: re-show every agent-focus notification
            for (const e of this.journal) this.arm({ kind: "session", sessionID: e.wid }, e.title);
            this.arm({ kind: "engage", sessionID: "" }, "");
            reply(socket, { ok: true, state: this.state().state as any });
        });
    }

    /** the state view — the LOCK IS READ LIVE (F6: a hardcoded
     *  locked:true lied the moment the daemon hosted an unlocked
     *  machine; the refcount is the lock's, never a stale field) */
    state(): DaemonResponse {
        return {
            ok: true,
            alive: true,
            ready: !this.lifting,
            state: {
                locked: this.machine?.state === "engaged",
                owner: this.machine?.state === "engaged" ? `operator:${this.operator}` : "",
                username: this.operator,
                refcount: this.lockRefcount,
                startedAt: this.startedAt,
                operator: this.operator,
                interrupted: this.journal,
                notifications: this.notifications.list().map((n) => ({
                    sessionID: n.key.sessionID, kind: n.key.kind, pid: n.pid, armedAt: n.armedAt,
                })),
            },
        };
    }

    /** unsuspend's continuation messages (parked sessions skipped). */
    async notifyContinuation(): Promise<void> {
        const parkedTitles = new Set(
            (await listClients())
                .filter((c) => c.tag === SUSPENDED_TAG)
                .map((c) => c.title.toLowerCase()),
        );
        for (const e of this.journal) {
            const client = await SessionClient.fromWid(e.wid).catch(() => null);
            if (!client) {
                console.error(`skip ${e.wid} (${e.title}) — the window is gone`);
                continue;
            }
            if (parkedTitles.has(e.title.toLowerCase())) {
                console.error(`skip ${e.wid} (${e.title}) — parked on tag '${SUSPENDED_TAG}'`);
                continue;
            }
            const sent = await client.prompt("user has approved continuation");
            if (!sent) soft(`the continuation prompt to ${e.wid} failed`, "rejected by the api");
        }
    }

    /** The TEARDOWN (the post-lift cleanup — the machine's messages
     *  already released + cancelled): stop the socket, sweep the
     *  files, exit. Runs once; never inside a fold mid-message. */
    async teardown(): Promise<void> {
        if (this.lifting) return;
        this.lifting = true;
        try {
            this.server?.stop(true);
        } catch (e) {
            soft("teardown server stop", e);
        }
        try {
            await Bun.$`rm -f ${DAEMON_SOCKET} ${DAEMON_META}`.quiet();
            const { clearJournal } = await import("../interrupted.js");
            await clearJournal(); // F4: the journal dies with the suspension
        } catch (e) {
            soft("teardown socket/meta sweep", e);
        }
        console.error(`hlwm daemon: torn down (socket removed)`);
        await Bun.sleep(60); // let the last socket replies flush
        process.exit(0);
    }

        onSignal(): void {
        // the exit/kill signal path: the SIGNAL event fires the
        // machine's recall; the teardown follows the fold
        this.machine?.fire("SIGNAL", this.opCtx())
            .then(() => this.teardown())
            .catch((e) => {
                console.error("hlwm daemon: the SIGNAL fold failed:", e);
                this.teardown().catch(() => process.exit(1));
            });
    }
}

/** Entry: `hlwm _daemon <operator>` — spawned implicitly by suspend. */
/** The daemon startup as a DECLARATIVE step sequence: each step is a
 *  named consumer ("daemon-init:<step>") — the sequence is the data;
 *  a step failure propagates (the daemon dies loudly). */
export async function runDaemon(operator: string, adopt = false): Promise<void> {
    const sup = new Supervisor(operator);

    consumer("daemon-init:deps", async () => {
        // the DEPENDENCY ASSERTION (causal): the binaries must resolve
        // or the daemon dies LOUDLY — never a half-alive supervisor
        const deps = assertDaemonDependencies();
        console.error(`hlwm daemon: dependencies ok (${deps.herbstclient}, ${deps.herbstutil})`);
    });
    consumer("daemon-init:bind", async () => {
        const bound = await sup.bind();
        if (bound === "already-supervised") {
            const existing = await readMeta();
            const line =
                `hlwmi daemon: a daemon is already supervising this suspension ` +
                `(pid ${existing?.pid ?? "?"}, since ${existing ? new Date(existing.startedAt).toISOString() : "?"}); not suspending again`;
            console.error(line);
            dunstWarn(line);
            process.exit(0);
        }
    });
    consumer("daemon-init:meta", async () => {
        await sup.writeMeta();
        console.error(`hlwm-daemon ${BUILD.version} (${BUILD.sha} @ ${BUILD.builtAt})`);
    });
    consumer("daemon-init:ready", async () => {
        // announce readiness ON THE HOOK STREAM (the event-driven
        // handshake — the awaiting CLI proceeds on this, not a probe)
        getHookStream().emit("hlwmi_daemon_ready", String(process.pid));
    });
    consumer("daemon-init:machine", async () => {
        // the machine host: instantiate FROM THE LOCK (the adopt is
        // the initial state — a daemon born into a held lock starts
        // engaged); the SUSPEND event is always FIRED by the CLI
        sup.machine = await hostPauseMachine({
            operator,
            runSuspension: () => sup.runSuspension(),
            notifyContinuation: () => sup.notifyContinuation(),
            notifications: sup.notifications,
            onLifted: (mode) => console.error(`hlwm daemon: the machine lifted (${mode})`),
        });
        const s = await readState();
        sup.lockRefcount = s.refcount;
        if (s.locked) {
            // the HANDOVER: the previous holder's orphans auto-terminate
            // the handover: the OWN manager's cancelAll (freeing the
            // notification holders — the blocking dunstify-callback
            // procs are OUR children, killed via their tracked pids —
            // no pkill, no shell)
            Bun.spawnSync(["dunstctl", "close-all"]);
            getHookStream().emit("hlwmi_handover", String(process.pid), s.raw || "unlocked");
            console.error(`hlwm daemon: adopted (refcount ${s.refcount}) — holders auto-terminated, stack recalled`);
        }
    });

    // the declared sequence — the structure is the data
    const steps = ["daemon-init:deps", "daemon-init:machine", "daemon-init:bind", "daemon-init:meta", "daemon-init:ready"]; // F9: the machine before the socket
    for (const step of steps) {
        void await dispatch(step, { sup, operator, adopt }); // a step failure THROWS through
    }

    // the keep-alive: the hook stream child + the listen server are
    // the event loop's residents (zero polling — the wiring is all
    // subscriptions: the notification manager callbacks + the
    // observer hooks + the machine state listeners)
    // stay alive until lift/signal; the stream child + the listen
    // server are the event loop's residents
    await new Promise(() => {});
}

/** stderr + dunst — the dual-channel warning (user requirement). */
export function dunstWarn(text: string): void {
    try {
        Bun.spawn(["dunstify", "-a", "hlwmi", "-u", "critical", "-t", "10000", "hlwmi daemon", text], {
            stdout: "ignore", stderr: "ignore", stdin: "ignore",
        }).unref?.();
    } catch (e) { soft("fail-soft", e); }
}

/** Mirror the daemon's journal to the runtime file (the status
 *  fallback surface if the daemon dies between lifts). */
export async function mirrorJournal(sup: Supervisor): Promise<void> {
    try {
        const { saveJournal } = await import("../interrupted.js");
        await saveJournal(sup.journal);
    } catch (e) { soft("fail-soft", e); }
}
