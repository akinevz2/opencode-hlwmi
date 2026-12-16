// src/commands/notif-action.ts — the ONE-SHOT reentrant notification
// callback handler — LIBRARY-LEVEL ONLY (v0.3.0: it runs inside the
// hlwm-daemon binary via `hlwm-daemon notif-action <id> <action>`;
// there is no verb on the hlwm gateway's surface).
//
// A notification's context action spawns the daemon binary exactly
// once; the handler posts {op:"notif-action"} through the daemon's
// named socket (authenticated with the 0600 sidecar token — the
// subcommand delegation credential) and exits. The DAEMON performs
// the action and re-arms the same notification in-process.

import { readMeta, metaAlive, daemonCall } from "../lib/daemon/client.js";

/** The one-shot handler (routed from daemon-main.ts). */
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
