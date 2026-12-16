// src/lib/daemon/protocol.ts — the daemon wire protocol (v0.2.1).
//
// One unix socket at $XDG_RUNTIME_DIR/hlwmi/daemon.sock, one JSON
// object per line both ways. Every request carries { op, token?,
// ...payload }; every response is { ok, ... } — the daemon is the
// ONLY arbiter of suspend supervision: all other hlwm commands talk
// to it for authentication of subcommand delegation, status, and
// notification sync. The socket (and the 0600 token sidecar) is
// removed when the suspension is lifted.

import { RUNTIME_DIR } from "../runtime.js";

export const DAEMON_SOCKET = `${RUNTIME_DIR}/daemon.sock`;
export const DAEMON_META = `${RUNTIME_DIR}/daemon.json`;

export type DaemonOp =
    | "ping"
    | "status"
    | "auth"
    | "notif-action"
    | "observer-toggle"
    | "suspend"
    | "observer-close"
    | "halt"
    | "decrement"
    | "lift"
    | "review";

export interface DaemonRequest {
    op: DaemonOp;
    /** the 0600 token from daemon.json — the delegation credential */
    token?: string;
    sessionID?: string;
    title?: string;
    action?: "focus" | "halt" | "review";
    mode?: "resume" | "unsuspend" | "force";
    who?: "operator" | "loop" | "agent" | "cli";
}

export interface DaemonResponse {
    ok: boolean;
    error?: string;
    // ping/status payloads
    alive?: boolean;
    ready?: boolean;
    state?: DaemonStateView;
    role?: string;
}

export interface DaemonStateView {
    locked: boolean;
    owner: string;
    username: string;
    refcount: number;
    startedAt: number;
    operator: string;
    interrupted: Array<{ wid: string; title: string; interruptedAt: number; halted: boolean }>;
    notifications: Array<{ sessionID: string; kind: "session" | "engage"; pid: number; armedAt: number }>;
}

/** The metadata sidecar (0600): liveness + the delegation token. */
export interface DaemonMeta {
    pid: number;
    socket: string;
    token: string;
    startedAt: number;
    operator: string;
    version: string;
    /** the daemon binary's build provenance — the CLI compares its own
     *  BUILD against this at invocation (a stale daemon is refused). */
    build?: { version: string; sha: string; builtAt: string };
}
