// src/commands/suspend.ts — HUMAN ONLY (spec §2), v0.2.1.
//
//   hlwm suspend [--ensure '<herbstclient expr>'] [reason...]
//
// IMPLICITLY spawns the suspension daemon (detached): the daemon owns
// the socket, the 0600 delegation token, the refcounted lock, the
// interrupted-session journal and the notification state machine —
// the CLI just gates, warns, spawns and waits for the handshake.
//
// Pre-checks (the no-redundant-suspension rule):
//   - the WM lock already held → warn to STDERR + dunst with the
//     session's status, do NOT suspend again, exit 0
//   - a live daemon socket → same dual-channel warning + status,
//     exit 0 (the new-daemon check also runs in the daemon itself)

import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { OPERATOR_CONFIG } from "../lib/config.js";
import { hc, ensureLockAttr } from "../lib/wm.js";
import { readState } from "../lib/lock.js";
import { ensureRuntimeDir } from "../lib/runtime.js";
import { ensureDaemon } from "../lib/resources/ensure.js";
import { readMeta, authedCall, DAEMON_SOCKET } from "../lib/daemon/client.js";
import { dunstWarn } from "../lib/daemon/server.js";
import { daemonFreshnessWarning } from "../lib/build-meta.js";
import { soft } from "../lib/soft.js";

export const SUSPENDED_TAG = "suspended";

export default defineCommand({
    name: "suspend" as never,
    description:
        "take the agent lock (HUMAN ONLY): spawn the suspension daemon, interrupt opencode sessions, notify",
    options: {
        ensure: option(z.string().optional(), {
            description: "herbstclient expression run FIRST, before the lock (e.g. a chain)",
            short: "e",
        }),
    },
    handler: async ({ flags, positional }) => {
        const failure = await operatorGate(positional);
        if (failure) {
            console.error(failure);
            process.exit(3);
        }

        // --ensure: settle the layout BEFORE the lock
        if (flags.ensure) {
            const r = await hc(flags.ensure.split(" ")[0], ...flags.ensure.split(" ").slice(1));
            if (!r?.ok) {
                console.error(`--ensure failed: ${r?.stderr?.trim() || "herbstclient error"}`);
                process.exit(4);
            }
        }

        await ensureRuntimeDir();

        await ensureLockAttr();

        // the CAUSAL FRESH launch: ensure the daemon (launch --adopt if
        // the socket is dead) — then, IF UNLOCKED, the RUNNING daemon
        // consumes daemon:suspend (the fresh suspension in place: the
        // observer's keeper daemon engages it — no second daemon); a
        // HELD lock is the refusal (never suspend a suspension)
        const lockState = await readState();
        if (lockState.locked) {
            const line =
                `hlwmi is already suspended — no need to suspend a suspended session ` +
                `(owner ${lockState.owner}, refcount ${lockState.refcount})`;
            console.error(line);
            dunstWarn(line);
            process.exit(0);
        }
        try {
            const meta = await ensureDaemon({ operator: process.env.USER ?? "unknown" });
            const res = await authedCall({ op: "suspend", who: "cli" });
            if (!res?.ok) {
                throw new Error(res?.error ?? "the daemon did not accept the suspension");
            }
            console.log(
                `hlwmi suspended — daemon supervising (pid ${meta.pid}, socket ${DAEMON_SOCKET}, build ${meta.build?.sha ?? "unknown"})`,
            );
        } catch (e) {
            const line = `hlwmi: the causal daemon launch failed: ${e instanceof Error ? e.message : String(e)}`;
            console.error(line);
            dunstWarn(line);
            process.exit(5);
        }
    },
});

/** The human gate: operator allowlist + (a TTY owned by the user OR a
 *  herbstclient spawn — the keybinds are the operator's own hands). */
export async function operatorGate(positional: string[]): Promise<string | null> {
    const user = process.env.USER ?? "";
    if (!OPERATOR_CONFIG.operators.includes(user)) {
        return `hlwmi suspend is human-only: ${user || "unknown user"} is not on the operator allowlist`;
    }
    const keybindOrigin = await isKeybindOrigin();
    if (!process.stdin.isTTY && !keybindOrigin && !OPERATOR_CONFIG.allow_non_tty) {
        return "hlwmi suspend requires a terminal owned by the operator (no TTY on stdin; keybind spawns are accepted)";
    }
    if (positional.length) {
        // the reason words are accepted and recorded on stderr only
        console.error(`reason: ${positional.join(" ")}`);
    }
    return null;
}

/** Walk the parent chain for herbstclient/herbstluftwm — a wm keybind
 *  spawn IS the operator's hand even without a TTY. */
export async function isKeybindOrigin(): Promise<boolean> {
    try {
        let pid = process.ppid;
        for (let i = 0; i < 6 && pid > 1; i++) {
            const comm = (await Bun.file(`/proc/${pid}/comm`).text()).trim();
            if (comm === "herbstclient" || comm === "herbstluftwm" || comm === "hlwm") return true;
            const stat = await Bun.file(`/proc/${pid}/stat`).text();
            pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || 1;
        }
    } catch (e) { soft("fail-soft", e); }
    return false;
}
