// src/daemon-main.ts — the hlwm-daemon ENTRY (the second binary).
//
// Built alongside hlwm (`bun build --compile src/daemon-main.ts` →
// dist/hlwm-daemon; the adapter stows both artifacts side by side).
// The suspension daemon and the one-shot reentrant notification
// callbacks live HERE, never on the hlwm gateway's verb surface:
//
//   hlwm-daemon run <operator>                  — the supervisor
//   hlwm-daemon notif-action <id> <action>      — the reentrant callback
//
// Both are spawned ONLY by hlwmi's own machinery (suspend arms the
// daemon; the notifications' actions spawn the notif-action form).

import { runDaemon } from "./lib/daemon/server.js";
import { notifActionHandler } from "./commands/notif-action.js";
import { buildLabel } from "./lib/build-meta.js";

const argv = process.argv.slice(2);
const mode = argv[0] ?? "";

switch (mode) {
    case "run":
        await runDaemon(argv[1] ?? "unknown", argv.includes("--adopt"));
        process.exit(0);
        break;
    case "notif-action":
        await notifActionHandler(argv[1] ?? "", argv[2] ?? "");
        process.exit(0);
        break;
    case "version":
        console.log(buildLabel());
        process.exit(0);
        break;
    default:
        console.error(`hlwm-daemon: usage: hlwm-daemon run <operator> | notif-action <sessionID> <action> | version`);
        process.exit(2);
}
