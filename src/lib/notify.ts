// src/lib/notify.ts — the agent-focus notification surface (v0.2.1).
//
// NO LOOPS. The daemon owns the notification state machine in-process:
//
//   arm(key, title) — spawn ONE dunstify-callback notification whose
//     context actions are one-shot reentrant callbacks:
//       "bring to foreground" → hlwm _notif-action <sessionID> focus
//       "halt"                → hlwm _notif-action <sessionID> halt
//     the one-shot posts {op:"notif-action"} through the named socket
//     (authenticated with the 0600 sidecar token) and exits.
//
//   the daemon performs the action, then RE-ARMS the same notification
//   (recursive re-entrancy, in-process) until the suspension is lifted;
//   an expired notification (no selection → dunstify-callback exits
//   silently) is re-armed by the daemon's exit watcher.
//
//   lift() — the daemon kills every armed notification process, clears
//   its registry and removes the socket. Nothing lingers.

import { runtimeFile } from "./runtime.js";
import { recordCall } from "./trace.js";
import { matchWindowForTitle, listClients, hc } from "./wm.js";
import { soft } from "./soft.js";

const DUNSTIFY_CALLBACK = process.env.HLWMI_DUNSTIFY_CALLBACK ?? `${process.env.HOME}/.local/bin/dunstify-callback`;
export const NOTIF_APP = "hlwmi";
export const ENGAGE_TITLE = "hlwm suspend engaged";
export const ENGAGE_BODY =
    "agentic instrumentation is paused; the window manager is locked to operator priority.";
export const NOTIF_TIMEOUT = 900000;

export interface NotificationKey {
    kind: "session" | "engage";
    sessionID: string; // "" for the engage notification
}

export function pidFileName(key: NotificationKey): string {
    return runtimeFile(`notif.${key.sessionID || "engage"}.pid`);
}

export function shellQuote(s: string): string {
    return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Build the reentrant one-shot callback command (a string — the
 *  dunstify-callback machinery runs it under bash -c with the
 *  selected item appended as $1). The callback is the DAEMON BINARY's
 *  notif-action form — never a verb on the gateway surface. */
export function reentrantCallback(sessionID: string): string {
    return [daemonBinary(), "notif-action", sessionID].map(shellQuote).join(" ");
}

/** The daemon binary: next to the running artifact (the standalone
 *  layout — both stow artifacts sit side by side), else the dev entry
 *  under bun ("bun <repo>/src/daemon-main.ts"). */
export function daemonBinary(): string {
    if (process.env.HLWMI_DAEMON_BIN) return process.env.HLWMI_DAEMON_BIN;
    if (process.argv[0] === process.execPath) {
        return `${process.execPath.slice(0, process.execPath.lastIndexOf("/"))}/hlwm-daemon`;
    }
    // dev: the shim scripts may run under plain bun — the dev entry
    return `${process.execPath} ${import.meta.dir}/../daemon-main.ts`;
}

/** Spawn ONE notification (the daemon's re-arm primitive). Returns
 *  the process so the daemon can watch for expiry / kill on lift. */
export function spawnNotification(opts: {
    summary: string;
    body: string;
    items: string;
    sessionID: string;
}): any {
    const args = [
        "-a", NOTIF_APP,
        "-u", "critical",
        "-t", String(NOTIF_TIMEOUT),
        opts.summary,
        opts.body,
        reentrantCallback(opts.sessionID),
    ];
    recordCall("dunstify-callback", args);
    const proc = Bun.spawn([DUNSTIFY_CALLBACK, ...args], {
        stdout: "ignore",
        stderr: "ignore",
        stdin: "pipe",
    });
    try {
        proc.stdin.write(opts.items);
        proc.stdin.end();
    } catch (e) { soft("fail-soft", e); }
    return proc;
}

/** Best-effort window match (the "OC | <session title>" titles). */
export async function findSessionWindow(title: string): Promise<string | null> {
    const clients = await listClients();
    return matchWindowForTitle(clients, title)?.winid ?? null;
}
