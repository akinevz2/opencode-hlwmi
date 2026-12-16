// src/lib/resources/session-client.ts — the SESSION CLIENT resource
// (library level): an OpenCode session AS ITS HERBSTLUFTWM WINDOW.
//
// IDENTITY (v0.3.0 — the window-first refactor): a tracked session is
// identified PRIMARILY by the herbstluftwm client wid. The opencode
// session id is carried ONLY AS A VERIFIED ATTRIBUTE: the client
// window's primary process must be the opencode TUI actually hosting
// that session id (the process tree: client pid → pgid → the opencode
// cmdline's -s flag → the session existence check). A SessionClient
// CANNOT exist without its window — the "window-tied tracking" is not
// a filter, it is the constructor.
//
// Every operation (interrupt/message/prompt) is a METHOD on the
// resource — no call site handles session id strings.

import { listClients, type ClientInfo, hc } from "../wm.js";
import { interruptSession, sendSynthetic, sendPrompt } from "../opencode-api.js";
import { ResolutionError, soft } from "../soft.js";

export class SessionClient {
    readonly wid: string;
    readonly info: ClientInfo;
    private _sessionId: string | null | undefined;

    private constructor(info: ClientInfo) {
        this.wid = info.winid;
        this.info = info;
    }

    /** From the wid: the client must exist (a SessionClient without a
     *  window cannot be constructed — throws). */
    static async fromWid(wid: string): Promise<SessionClient> {
        const clients = await listClients();
        const info = clients.find((c) => c.winid === wid);
        if (!info) {
            throw new ResolutionError(`no herbstluftwm client '${wid}' — a session client cannot exist without its window`);
        }
        return new SessionClient(info);
    }

    /** The currently focused window (the caller's own TUI, at the
     *  moment of the turn). */
    static async focused(): Promise<SessionClient> {
        const clients = await listClients();
        const r = await hc("attr", "clients.focus.winid");
        const wid = r?.ok ? r.stdout.trim() : "";
        const info = clients.find((c) => c.winid === wid);
        if (!info) throw new ResolutionError("the focused client has no attr entry");
        return new SessionClient(info);
    }

    /** ALL window-backed opencode sessions (the "OC | " titles): the
     *  tracking universe — a session without a window is not in it. */
    static async all(): Promise<SessionClient[]> {
        const clients = await listClients();
        return clients
            .filter((c) => c.title.startsWith("OC | "))
            .map((c) => new SessionClient(c));
    }

    title(): string {
        return this.info.title.replace(/^OC \| /, "");
    }

    /** The VERIFIED session id: the window's primary process must be
     *  the opencode TUI hosting it. The -s flag in the process tree
     *  (client pid → the process group → any opencode cmdline) is the
     *  claim; the API session list is the verification. */
    async sessionId(): Promise<string | null> {
        if (this._sessionId !== undefined) return this._sessionId;
        const claimed = await this.claimedSessionId();
        if (!claimed) {
            this._sessionId = null;
            return null;
        }
        // the verification: the session exists on the API (the TUI
        // hosting it is alive); the claim alone is not the truth
        const { listSessions } = await import("../opencode-api.js");
        const sessions = await listSessions();
        const verified = sessions.some((s) => s.id === claimed);
        this._sessionId = verified ? claimed : null;
        if (!verified) {
            console.error(`[session-client] ${this.wid}: the claimed session ${claimed} is NOT on the API — the window's TUI does not host it (stale/replaced?)`);
        }
        return this._sessionId;
    }

    /** The claim: the opencode cmdline's -s flag in the window's
     *  process tree (the client pid first, then the pgid). */
    private async claimedSessionId(): Promise<string | null> {
        const pids = [this.info.pid, this.info.pgid].filter((p): p is number => !!p);
        for (const pid of pids) {
            try {
                const cmdline = (await Bun.file(`/proc/${pid}/cmdline`).text()).replace(/\0/g, " ");
                const m = cmdline.match(/-s\s+(ses_\w+)/);
                if (m) return m[1];
            } catch (e) {
                soft(`the cmdline read for pid ${pid} (the process died between the read?)`, e);
            }
        }
        return null; // a plain `opencode` TUI (the default session) — unverifiable this way
    }

    async isRunning(): Promise<boolean> {
        const active = await (await import("../opencode-api.js")).activeSessions();
        const id = await this.sessionId();
        return id ? (active[id]?.type === "running") : false;
    }

    /** interrupt THIS client's session (the verified id only). A
     *  self-target (the currently focused window = the caller's TUI)
     *  SCORES — the misidentification witness. */
    async interrupt(): Promise<boolean> {
        await this.witnessSelf("interrupt");
        const id = await this.sessionId();
        if (!id) throw new ResolutionError(`cannot interrupt ${this.wid}: the window's TUI session is unverified`);
        return interruptSession(id);
    }

    /** the pause message (synthetic). */
    async message(text: string): Promise<boolean> {
        await this.witnessSelf("message");
        const id = await this.sessionId();
        if (!id) throw new ResolutionError(`cannot message ${this.wid}: the window's TUI session is unverified`);
        return sendSynthetic(id, text);
    }

    /** the continuation prompt. */
    async prompt(text: string): Promise<boolean> {
        await this.witnessSelf("prompt");
        const id = await this.sessionId();
        if (!id) throw new ResolutionError(`cannot prompt ${this.wid}: the window's TUI session is unverified`);
        return sendPrompt(id, text);
    }

    /** The SELF-IDENTIFICATION context (the debug print, not a
     *  score): an effecting op on the currently focused window is
     *  probable self-targeting — printed for the caller's witness. */
    private async witnessSelf(op: string): Promise<void> {
        const r = await hc("attr", "clients.focus.winid");
        const focused = r?.ok ? r.stdout.trim() : null;
        if (focused && focused === this.wid) {
            console.log(`[session-client] ${op} on ${this.wid} (${this.title()}) — that is the CURRENTLY FOCUSED window (the caller's own TUI?)`);
        }
    }
}
