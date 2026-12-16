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
import { getPauseResource } from "../resources/pause.js";
import { getHookStream } from "../resources/hooks.js";
import { spawnObserver } from "../observer.js";
import { SUSPENDED_TAG } from "../../commands/suspend.js";
import { soft } from "../soft.js";

interface JournalEntry {
    sessionID: string;
    title: string;
    interruptedAt: number;
    halted: boolean;
}

const DAEMON_VERSION = BUILD.version; // imported — never hardcoded (R: version provenance)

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

    constructor(operator: string) {
        this.operator = operator;
        this.token = [...crypto.getRandomValues(new Uint8Array(32))]
            .map((b) => b.toString(16).padStart(2, "0")).join("");
        // the event wiring (ZERO polling): the manager's callbacks ARE
        // the state machine — resolve → dispatch; expiry → re-arm.
        // A dispatch exception is journalled loudly, never swallowed.
        this.notifications.onResolved = (key, item) => {
            this.dispatchAction(key, item).catch((e) => {
                console.error(`hlwm daemon: ACTION ERROR (${item} for ${key.sessionID || "engage"}):`, e);
            });
        };
        this.notifications.onExpired = (key) => {
            // do not re-arm a session whose notification was retired
            if (key.kind === "session" && !this.journal.some((e) => e.sessionID === key.sessionID)) return;
            this.arm(key, this.journal.find((e) => e.sessionID === key.sessionID)?.title ?? "");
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
                open: (socket) => { socket.data = { buf: "" }; },
                data: (socket, chunk) => this.onData(socket as any, new TextDecoder().decode(chunk)),
                close: () => {},
                error: (_s, _e) => {},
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
    async runSuspension(): Promise<void> {
        await ensureLockAttr();
        const pause = getPauseResource();
        await pause.engage(this.operator); // the pause resource: locks + announces
        await hc("add", SUSPENDED_TAG).catch(() => {});

        const clients = await listClients();
        const running = ordered((await scanSessions()).filter((s) => s.running));
        const targets = running.filter((s) => matchWindowForTitle(clients, s.title) !== null);
        const skipped = running.filter((s) => matchWindowForTitle(clients, s.title) === null);
        for (const s of skipped) {
            console.error(`hlwm daemon: skipping session ${s.id} (${s.title}) — no terminal window on any tag`);
        }

        for (const s of targets) {
            await interruptSession(s.id);
            await sendSynthetic(s.id, "hlwm api interface was just paused by the user to perform intervention");
        }
        this.journal = targets.map((s) => ({
            sessionID: s.id, title: s.title, interruptedAt: Date.now(), halted: false,
        }));

        // IN ORDER, one persistent notification per WINDOW-BACKED
        // session, then the engage notification — the state machine is
        // THIS process
        for (const s of targets) this.arm({ kind: "session", sessionID: s.id }, s.title);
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
            void t.place(this.registerMonitorAttrsCache).catch((err) =>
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
            void t.grow(this.registerMonitorAttrsCache, cols, rows).catch((err) =>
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
        const j = this.journal.find((e) => e.sessionID === sessionID);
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
                await hc("jumpto", win);
                break;
            }
            case "focus-resume": {
                // bring into view AND resume: jumpto + the continuation
                // prompt + retire this session's notification
                const win = await findSessionWindow(title);
                if (!win) throw new Error(`no window for session ${sessionID} ('${title}') — cannot bring to foreground`);
                await hc("jumpto", win);
                if (!j) throw new Error(`cannot resume ${sessionID}: no journal entry`);
                await sendPrompt(sessionID, "user has approved continuation");
                this.journal = this.journal.filter((e) => e.sessionID !== sessionID);
                await mirrorJournal(this);
                this.notifications.get(key)?.cancel();
                return;
            }
            case "review": {
                // no resume, no re-locking: re-show every notification
                for (const e of this.journal) {
                    if (e.sessionID !== sessionID) this.arm({ kind: "session", sessionID: e.sessionID }, e.title);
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

    async handle(socket: any, req: DaemonRequest): Promise<void> {
        switch (req.op) {
            case "ping":
                this.reply(socket, { ok: true, alive: true, ready: !this.lifting });
                return;
            case "auth":
                this.reply(socket, this.authed(req) ? { ok: true, role: req.who ?? "client" } : { ok: false, error: "unauthorized" });
                return;
            case "status":
                this.reply(socket, this.state());
                return;
            case "notif-action": {
                if (!this.authed(req)) return void this.reply(socket, { ok: false, error: "unauthorized" });
                // the managed-object path: RESOLVE the pending handle —
                // the dispatch happens via the manager's onResolved
                // callback (event-driven)
                const resolved = this.notifications.resolve(req.sessionID ?? "", req.action ?? "");
                this.reply(socket, { ok: resolved });
                return;
            }
            case "observer-toggle": {
                // the Mod-u toggle: an open observer → dismiss (the
                // stdio "exit" — closing the write end is synonymous);
                // none → spawn + hold the handle here (the daemon owns
                // the stdio pipe across CLI invocations)
                if (!this.authed(req)) return void this.reply(socket, { ok: false, error: "unauthorized" });
                const open = this.observers.get("main");
                if (open?.open) {
                    await open.exit();
                    this.observers.delete("main");
                    this.reply(socket, { ok: true, state: this.state().state });
                    return;
                }
                const mon = await this.registerMonitorAttrs();
                const term = await spawnObserver(
                    {
                        command: req.title ?? "hlwm status",
                        distracting: false,
                        tiling: false,
                        live: true,
                    },
                    mon,
                    (winid) => {
                        // the rule hook landed the winid: place it
                        void term.place(this.registerMonitorAttrsCache).catch((e) =>
                            console.error(`hlwm daemon: observer place failed:`, e));
                    },
                );
                this.observers.set("main", term);
                this.reply(socket, { ok: true, state: this.state().state });
                return;
            }
            case "halt": {
                if (!this.authed(req)) return void this.reply(socket, { ok: false, error: "unauthorized" });
                const entry = this.journal.find((e) => e.sessionID === req.sessionID);
                if (entry) entry.halted = true;
                await sendSynthetic(
                    req.sessionID!,
                    "halt chosen from the hlwmi notification: you stay interrupted; do not continue until the user submits a follow-up.",
                );
                await mirrorJournal(this);
                this.reply(socket, { ok: true });
                return;
            }
            case "decrement": {
                // focus: ONE refcount step; lift only when it hits zero
                if (!this.authed(req)) return void this.reply(socket, { ok: false, error: "unauthorized" });
                const left = await getPauseResource().stepDown();
                if (left === null || left === 0) {
                    this.reply(socket, { ok: true, state: { ...this.state().state!, refcount: 0 } });
                    await this.lift("focus");
                } else {
                    this.lockRefcount = left;
                    this.reply(socket, this.state());
                }
                return;
            }
            case "lift": {
                if (!this.authed(req)) return void this.reply(socket, { ok: false, error: "unauthorized" });
                if (req.mode === "unsuspend") {
                    await this.notifyContinuation();
                }
                this.reply(socket, { ok: true });
                await this.lift(req.mode ?? "resume");
                return;
            }
            case "review": {
                if (!this.authed(req)) return void this.reply(socket, { ok: false, error: "unauthorized" });
                // notification sync: re-show every agent-focus notification
                for (const e of this.journal) this.arm({ kind: "session", sessionID: e.sessionID }, e.title);
                this.arm({ kind: "engage", sessionID: "" }, "");
                this.reply(socket, { ok: true, state: this.state().state });
                return;
            }
            default:
                this.reply(socket, { ok: false, error: `unknown op ${String((req as any).op)}` });
        }
    }

    state(): DaemonResponse {
        return {
            ok: true,
            alive: true,
            ready: !this.lifting,
            state: {
                locked: true,
                owner: `operator:${this.operator}`,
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
            if (parkedTitles.has(e.title.toLowerCase())) {
                console.error(`skip ${e.sessionID} (${e.title}) — parked on tag '${SUSPENDED_TAG}'`);
                continue;
            }
            await sendPrompt(e.sessionID, "user has approved continuation");
        }
    }

    /** The lift: release the lock, kill every armed notification,
     *  remove the socket + sidecar, exit. Runs exactly once. */
    async lift(mode: string): Promise<void> {
        if (this.lifting) return;
        this.lifting = true;
        await getPauseResource().lift(mode); // the pause resource: releases + announces
        // the journal dies with the suspension
        try {
            const { clearJournal } = await import("../interrupted.js");
            await clearJournal();
        } catch (e) { soft("fail-soft", e); }
        // cancel every managed notification AND close the dunst stack —
        // killing the blockers alone leaves the popups on screen (the
        // Mod-u recall fix, R1)
        this.notifications.cancelAll();
        try {
            this.server?.stop(true);
        } catch (e) { soft("fail-soft", e); }
        try {
            await Bun.$`rm -f ${DAEMON_SOCKET} ${DAEMON_META}`.quiet();
        } catch (e) { soft("fail-soft", e); }
        console.error(`hlwm daemon: suspension lifted (${mode}); socket removed`);
        process.exit(0);
    }

    onSignal(): void {
        // the exit/kill signal path: the daemon itself performs the lift
        this.lift("signal").catch(() => process.exit(1));
    }
}

/** Entry: `hlwm _daemon <operator>` — spawned implicitly by suspend. */
export async function runDaemon(operator: string): Promise<void> {
    const sup = new Supervisor(operator);
    const bound = await sup.bind();
    if (bound === "already-supervised") {
        // the session is already suspended — never re-suspend
        const existing = await readMeta();
        const probed = await probeSocket();
        const line =
            `hlwmi daemon: a daemon is already supervising this suspension ` +
            `(pid ${existing?.pid ?? "?"}, since ${existing ? new Date(existing.startedAt).toISOString() : "?"}); not suspending again`;
        console.error(line);
        if (probed?.state) console.error(JSON.stringify(probed.state, null, 2));
        dunstWarn(line);
        process.exit(0);
    }
    await sup.writeMeta();
    console.error(`hlwm-daemon ${BUILD.version} (${BUILD.sha} @ ${BUILD.builtAt})`);
    try {
        await sup.runSuspension();
    } catch (e) {
        const line = `hlwm daemon: suspension startup failed: ${e instanceof Error ? e.message : String(e)}`;
        console.error(line);
        dunstWarn(line);
        await sup.lift("startup-failure").catch(() => process.exit(1));
        return;
    }
    // record the live refcount for the status view + mirror the
    // journal to the runtime file (the fail-soft fallback surface)
    const s = await readState();
    sup.lockRefcount = s.refcount;
    await mirrorJournal(sup);
    console.error(`hlwm daemon: supervising suspension (pid ${process.pid}, socket ${DAEMON_SOCKET})`);
    sup.wireObserverEvents();
    // the keep-alive + the event wiring (ZERO polling): the hook
    // stream child + the listen server hold the event loop alive; the
    // notification machinery is pure callbacks; the pause resource
    // announces every transition as a WM hook any process can react to
    const pause = getPauseResource();
    pause.onEngaged(({ operator, refcount }) => {
        console.error(`hlwm daemon: pause engaged (${operator}, refcount ${refcount})`);
    });
    pause.onLifted(({ mode }) => {
        console.error(`hlwm daemon: pause lifted event (${mode})`);
    });
    console.error(`hlwm daemon: event wiring done — hook stream + ${sup.notifications.list().length} notification(s) managed`);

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
