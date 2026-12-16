// src/commands/review.ts — minimize ALL dunst notifications, then
// immediately re-show every agent-focus notification (v0.2.1: the
// re-show rides the daemon's `review` op — its in-process
// notification state machine re-arms; no resume, no re-locking).
// Daemon absent → the direct spawn fallback.

import { defineCommand } from "@bunli/core";

import { hcRaw } from "../lib/wm.js";
import { authedCall, readMeta, metaAlive } from "../lib/daemon/client.js";
import { loadJournal } from "../lib/interrupted.js";
import { spawnNotification, ENGAGE_TITLE, ENGAGE_BODY } from "../lib/notify.js";

export default defineCommand({
    name: "review" as never,
    description: "minimize all dunst notifications, then re-show every agent-focus notification",
    handler: async () => {
        // 1) minimize everything dunst currently holds
        void await hcRaw("dunstctl", ["close-all"]); // best-effort minimize
        // pop the history so the minimized stack drains as needed
        for (let i = 0; i < 5; i++) {
            void await hcRaw("dunstctl", ["history-pop"]); // best-effort drain
        }

        // 2) daemon-first re-show (the daemon re-arms its state machine)
        const meta = await readMeta();
        if (meta && (await metaAlive(meta))) {
            const res = await authedCall({ op: "review", who: "cli" });
            if (res?.ok) {
                console.log("reviewed: dunst minimized, notifications re-armed by the daemon (no resume, no re-lock)");
                return;
            }
        }

        // 3) direct fallback: re-arm one notification per journaled
        //    session + the engage notification
        const journal = await loadJournal();
        for (const e of journal) {
            spawnNotification({
                summary: "hlwmi — agent interrupted",
                body: `${e.title || e.sessionID}\nintervention: the wm is locked to operator priority`,
                items: "bring to foreground\nhalt\n",
                sessionID: e.sessionID,
            });
        }
        spawnNotification({
            summary: ENGAGE_TITLE, body: ENGAGE_BODY,
            items: "review\n", sessionID: "",
        });
        console.log(
            `reviewed: dunst minimized, ${journal.length + 1} agent-focus notification(s) re-shown directly (no resume, no re-lock)`,
        );
    },
});
