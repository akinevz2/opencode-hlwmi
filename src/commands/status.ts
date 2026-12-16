// src/commands/status.ts — the lock view (v0.2.1): daemon-first. The
// daemon's `status` op is authoritative while it lives (lock, owner,
// refcount, the interrupted journal, the ARMED notifications — the
// notification sync). Daemon absent → the direct WM fallback (§7
// dead-PID warning and `resume --force` offer included).

import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { readState } from "../lib/lock.js";
import { listClients } from "../lib/wm.js";
import { loadJournal } from "../lib/interrupted.js";
import { scanSessions, ordered } from "../lib/probe.js";
import { authedCall, readMeta, metaAlive } from "../lib/daemon/client.js";
import { daemonFreshnessWarning } from "../lib/build-meta.js";
import { SUSPENDED_TAG } from "./suspend.js";

export default defineCommand({
    name: "status" as never,
    description: "lock state, refcount, owner, interrupted sessions, armed notifications",
    options: {
        quiet: option(z.boolean().default(false), {
            description: "machine-terse single line",
            short: "q",
            argumentKind: "flag",
        }),
        sessions: option(z.boolean().default(false), {
            description: "also list the opencode sessions (ordered: oldest running first)",
            short: "s",
            argumentKind: "flag",
        }),
    },
    handler: async ({ flags }) => {
        // daemon-first
        const meta = await readMeta();
        if (meta && (await metaAlive(meta))) {
            const res = await authedCall({ op: "status", who: "cli" });
            if (res?.ok && res.state) {
                const s = res.state;
                if (flags.quiet) {
                    console.log(`locked: yes refcount: ${s.refcount}`);
                    return;
                }
                console.log(`lock: HELD (daemon supervising, pid ${meta.pid})`);
                console.log(`owner: ${s.owner}  refcount: ${s.refcount}`);
                const stale = daemonFreshnessWarning(meta);
                if (stale) console.error(stale);
                if (meta.build) {
                    console.log(`daemon build: ${meta.build.version} (${meta.build.sha} @ ${meta.build.builtAt})`);
                }
                if (s.interrupted.length) {
                    console.log("interrupted sessions:");
                    for (const e of s.interrupted) {
                        console.log(`  ${e.sessionID}  ${e.title}${e.halted ? "  [halted — no auto-continue]" : ""}`);
                    }
                } else {
                    console.log("interrupted sessions: (none)");
                }
                if (s.notifications.length) {
                    console.log("armed notifications:");
                    for (const n of s.notifications) {
                        console.log(`  ${n.kind === "engage" ? "(engage)" : n.sessionID}  pid ${n.pid}  armed ${new Date(n.armedAt).toISOString()}`);
                    }
                } else {
                    console.log("armed notifications: (none)");
                }
                if (flags.sessions) await printSessions();
                return;
            }
        }

        // the direct WM fallback
        const state = await readState();
        if (flags.quiet) {
            console.log(`locked: ${state.locked ? "yes" : "no"} refcount: ${state.refcount}`);
            return;
        }

        console.log(`lock: ${state.locked ? "HELD" : "unlocked"}${state.locked ? "  (direct — no daemon alive)" : ""}`);
        if (state.locked) {
            console.log(`owner: ${state.owner}  refcount: ${state.refcount}`);
            if (state.lockPid !== null) {
                if (state.lockPidAlive) {
                    console.log(`locking pid: ${state.lockPid} (alive)`);
                } else {
                    console.log(
                        `locking pid: ${state.lockPid} (DEAD — the operator process crashed; run 'hlwm resume --force' to recover)`,
                    );
                }
            }
        }

        const journal = await loadJournal();
        if (journal.length) {
            console.log("interrupted sessions:");
            for (const e of journal) {
                console.log(`  ${e.sessionID}  ${e.title}${e.halted ? "  [halted — no auto-continue]" : ""}`);
            }
        } else {
            console.log("interrupted sessions: (none)");
        }

        const clients = await listClients();
        const parked = clients.filter((c) => c.tag === SUSPENDED_TAG);
        if (parked.length) {
            console.log(`clients on tag '${SUSPENDED_TAG}':`);
            for (const c of parked) {
                console.log(`  ${c.winid}  ${c.klass}  ${c.title}`);
            }
        } else {
            console.log(`clients on tag '${SUSPENDED_TAG}': (none)`);
        }

        if (flags.sessions) await printSessions();
    },
});

async function printSessions(): Promise<void> {
    const records = ordered(await scanSessions());
    console.log("opencode sessions (oldest running first, most recent interaction last):");
    for (const r of records) {
        console.log(`  ${r.id}  ${r.running ? "running" : "idle   "}  ${r.title}${r.directory ? `  (${r.directory})` : ""}`);
    }
}
