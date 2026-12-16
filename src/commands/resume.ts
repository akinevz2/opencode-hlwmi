// src/commands/resume.ts — release the suspension (v0.2.1).
//
// The lift signal goes THROUGH THE DAEMON (`lift {mode:"resume"}`):
// the daemon releases the lock, kills every armed notification,
// clears its journal and removes the socket. `--force` unlocks
// regardless of the recorded locking PID (the crashed-operator
// escape, §7). Idempotent: already unlocked → no-op. Daemon absent →
// the direct WM fallback (a crashed daemon must never leave a
// permanent lock either).

import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { release } from "../lib/lock.js";
import { readLockPid, pidAlive } from "../lib/wm.js";
import { authedCall, readMeta, metaAlive } from "../lib/daemon/client.js";
import { daemonFreshnessWarning } from "../lib/build-meta.js";
import { killLoops } from "../lib/notify-fallback.js";
import { clearJournal } from "../lib/interrupted.js";

export default defineCommand({
    name: "resume" as never,
    description: "release the agent lock WITHOUT messaging the interrupted sessions",
    options: {
        force: option(z.boolean().default(false), {
            description: "unlock even if the recorded locking PID is dead (crash recovery)",
            short: "f",
            argumentKind: "flag",
        }),
    },
    handler: async ({ flags }) => {
        const lockPid = await readLockPid();
        if (lockPid !== null && !pidAlive(lockPid) && !flags.force) {
            console.error(
                `the locking process (pid ${lockPid}) is dead — run 'hlwm resume --force' to recover`,
            );
            process.exit(5);
        }

        // the daemon-first lift signal — with the BUILD-MISMATCH assertion
        const meta = await readMeta();
        if (meta && (await metaAlive(meta))) {
            const stale = daemonFreshnessWarning(meta);
            if (stale) {
                // a stale daemon must never supervise: fall through to
                // the direct path, which lifts the lock safely
                console.error(stale);
            } else {
            const res = await authedCall({ op: "lift", mode: flags.force ? "force" : "resume", who: "cli" });
            if (res?.ok) {
                console.log("hlwmi resumed (daemon lifted the suspension; sessions not messaged)");
                return;
            }
            }
        }

        // daemon absent/dead: the direct fallback
        await release();
        await killLoops();
        await clearJournal();
        console.log("hlwmi resumed (direct fallback — the daemon was not alive; sessions not messaged)");
    },
});
