// src/commands/unsuspend.ts — unlock AND message every interrupted
// session the continuation note ("user has approved continuation"),
// v0.2.1. The lift signal goes THROUGH THE DAEMON (`lift
// {mode:"unsuspend"}` — the daemon sends the prompts, skips the
// sessions parked on the `suspended` tag, reaps its notifications and
// removes the socket). Daemon absent → direct fallback (spec §5).

import { defineCommand } from "@bunli/core";

import { release } from "../lib/lock.js";
import { authedCall } from "../lib/daemon/client.js";
import { ensureDaemonForLift } from "../lib/resources/ensure.js";
import { soft } from "../lib/soft.js";
import { killLoops } from "../lib/notify-fallback.js";
import { loadJournal, clearJournal } from "../lib/interrupted.js";
import { sendPrompt } from "../lib/opencode-api.js";
import { hc, listClients, OPENCODE_TITLE_PREFIX } from "../lib/wm.js";
import { SUSPENDED_TAG } from "./suspend.js";

export default defineCommand({
    name: "unsuspend" as never,
    description: "release the lock AND tell every interrupted session the user has approved continuation",
    handler: async () => {
        // the CAUSAL lift (launch --adopt when the daemon died holding)
        try {
            const meta = await ensureDaemonForLift();
            if (meta) {
                const res = await authedCall({ op: "lift", mode: "unsuspend", who: "cli" });
                if (res?.ok) {
                    console.log("hlwmi unsuspended (daemon lifted the suspension; sessions messaged)");
                    return;
                }
            }
        } catch (e) {
            console.error(e instanceof Error ? e.message : String(e));
        }

        // daemon absent: the direct fallback
        await release();

        // §5 skip list: who sits on `suspended`
        const parkedTitles = new Set(
            (await listClients())
                .filter((c) => c.tag === SUSPENDED_TAG)
                .map((c) => c.title.slice(OPENCODE_TITLE_PREFIX.length).trim().toLowerCase()),
        );

        const journal = await loadJournal();
        let resumed = 0;
        for (const entry of journal) {
            if (parkedTitles.has(entry.title.toLowerCase())) {
                console.log(`  skip ${entry.wid} (${entry.title}) — parked on tag '${SUSPENDED_TAG}'`);
                continue;
            }
            const sent = await sendPrompt(entry.wid, "user has approved continuation");
            if (!sent) {
                soft(`the continuation prompt to ${entry.wid} FAILED`, "the api call was rejected");
            }
            resumed++;
        }

        await killLoops();
        await clearJournal();
        console.log(
            `hlwmi unsuspended (direct fallback — the daemon was not alive; ${journal.length ? `${resumed} session(s) messaged` : "no sessions were interrupted"})`,
        );
    },
});
