// src/commands/notif-action.ts — the ONE-SHOT reentrant notification
// callback (v0.2.1 — no loops anywhere).
//
// A notification's context action spawns this exactly once:
//
//   hlwm _notif-action <sessionID> <focus|halt|review>
//
// it posts {op:"notif-action"} through the daemon's named socket
// (authenticated with the 0600 sidecar token — the subcommand
// delegation credential) and exits. The DAEMON performs the action
// and re-arms the same notification in-process. Exempt from the
// suspended guard: the machinery runs while the lock is held.

import { defineCommand } from "@bunli/core";
import { authedCall, readMeta, metaAlive, daemonCall } from "../lib/daemon/client.js";

/** The one-shot handler (also routed directly from index.ts). */
export async function notifActionHandler(sessionID: string, action: string): Promise<void> {
    if (!action) process.exit(2);
    const meta = await readMeta();
    if (meta && (await metaAlive(meta))) {
        const res = await daemonCall({
            op: "notif-action", sessionID, action: action as any,
            token: meta.token, who: "loop",
        });
        process.exit(res?.ok ? 0 : 1);
    }
    // no daemon: the notification machinery is dead — nothing to do
    process.exit(1);
}

export default defineCommand({
    name: "_notif-action" as never,
    description: "(hidden) one-shot reentrant notification callback → the daemon socket",
    handler: async ({ positional }) => {
        const [sessionID = "", action = ""] = positional;
        await notifActionHandler(sessionID, action);
    },
});
