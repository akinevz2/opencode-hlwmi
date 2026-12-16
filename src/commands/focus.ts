// src/commands/focus.ts — decrement ONLY the WM lock side (spec §3),
// v0.2.1: the signal goes THROUGH THE DAEMON (`decrement` op — the
// daemon performs the step and, when the refcount hits zero, performs
// the lift itself). Agents stay frozen; no resume, no re-interrupt.
// Idempotent guard: already unlocked → no-op. Daemon absent → direct
// fallback.

import { defineCommand } from "@bunli/core";

import { decrement } from "../lib/lock.js";
import { authedCall, readMeta, metaAlive } from "../lib/daemon/client.js";
import { daemonFreshnessWarning } from "../lib/build-meta.js";

export default defineCommand({
    name: "focus" as never,
    description: "give the operator the live WM back (one refcount step) — agents stay frozen",
    handler: async () => {
        const meta = await readMeta();
        if (meta && (await metaAlive(meta))) {
            const stale = daemonFreshnessWarning(meta);
            if (stale) {
                console.error(stale);
            } else {
            const res = await authedCall({ op: "decrement", who: "cli" });
            if (res?.ok) {
                const refcount = res.state?.refcount ?? 0;
                if (refcount === 0) {
                    console.log("wm unlocked for operator focus (daemon lifted the suspension)");
                } else {
                    console.log(`wm lock decremented — refcount ${refcount} (agents stay frozen)`);
                }
                return;
            }
            }
        }

        // daemon absent: the direct fallback
        const refcount = await decrement();
        if (refcount === null) {
            console.log("hlwmi is already unlocked — nothing to focus");
            return;
        }
        if (refcount === 0) {
            console.log("wm unlocked for operator focus (agents stay frozen; no daemon was alive)");
        } else {
            console.log(`wm lock decremented — refcount ${refcount} (agents stay frozen)`);
        }
    },
});
