// src/lib/daemon/disarm.ts — the DEBUG-ONLY disarm (library-level
// only; NEVER a verb on the gateway's surface, never compiled into
// either shipped artifact — it lives here as library code + the
// scripts/disarm.ts runner).
//
// Correctly disarms a running suspension daemon from debugging
// sessions:
//   1. authenticated `lift` through the socket (the daemon releases
//      the lock, kills its armed notifications, removes the socket);
//   2. if the daemon answers nothing (stuck): SIGTERM — its signal
//      handler performs the same lift;
//   3. belt-and-braces verification: the lock attribute MUST be empty
//      afterwards — any residue is force-released directly, the
//      journal + socket + meta are swept, and the dunst stack is
//      optionally cleared.
//
// Returns a per-step report for the caller to print.

import { readMeta, metaAlive, authedCall, DAEMON_META, DAEMON_SOCKET } from "./client.js";
import { daemonFreshnessWarning, BUILD } from "../build-meta.js";
import { release, readState } from "../lock.js";
import { clearJournal } from "../interrupted.js";
import { hc } from "../wm.js";
import { soft } from "../soft.js";

export interface DisarmReport {
    daemonWasAlive: boolean;
    daemonPid?: number;
    buildWarning?: string;
    steps: string[];
    lockCleared: boolean;
}

export async function disarmDaemon(opts: { clearDunst?: boolean } = {}): Promise<DisarmReport> {
    const steps: string[] = [];
    const report: DisarmReport = { daemonWasAlive: false, steps, lockCleared: false };

    const meta = await readMeta();
    if (meta && (await metaAlive(meta))) {
        report.daemonWasAlive = true;
        report.daemonPid = meta.pid;
        const stale = daemonFreshnessWarning(meta);
        if (stale) report.buildWarning = stale;

        // 1. the authenticated lift
        const res = await authedCall({ op: "lift", mode: "resume", who: "cli" });
        steps.push(res?.ok ? `socket lift accepted (daemon pid ${meta.pid})` : "socket lift NOT accepted");
        if (!res?.ok) {
            // 2. the signal path — the daemon's handler performs the lift
            try {
                process.kill(meta.pid, "TERM");
                steps.push(`SIGTERM sent to daemon pid ${meta.pid}`);
            } catch (e) { soft("gone", e); }
            await Bun.sleep(400);
        }
    } else {
        steps.push("no live daemon (meta absent or pid dead)");
    }

    // 3. verification + belt-and-braces sweep
    await Bun.sleep(300);
    const state = await readState();
    if (state.locked) {
        await release();
        steps.push("residual lock force-released directly");
    }
    for (const file of [DAEMON_SOCKET, DAEMON_META]) {
        try {
            Bun.spawnSync(["rm", "-f", file]);
        } catch (e) { soft("absent", e); }
    }
    await clearJournal();
    await hc("remove_attr", "my_hlwmi_lock_pid").catch(() => {});
    steps.push("socket/meta swept, journal cleared");

    if (opts.clearDunst) {
        Bun.spawnSync(["dunstctl", "close-all"]);
        steps.push("dunst stack closed");
    }

    const after = await readState();
    report.lockCleared = !after.locked;
    if (!report.lockCleared) steps.push("WARNING: the lock attr is still non-empty — inspect the WM");
    return report;
}

/** A one-line identity for the debug log (which binary disarmed). */
export function disarmCallerLabel(): string {
    return `disarm@${BUILD.sha}`;
}
