// src/index.ts — hlwmi: the operator-priority API gateway.
//
// Routing (§2/§3):
//   - the operator verbs (suspend/focus/resume/unsuspend/review/status/
//     complete) and the hidden notification-loop internals run as-is;
//   - EVERYTHING ELSE goes through the wrap path: the gate first (the
//     §2 refusal when the lock is held), then `hlwm <cmd> [...args]`
//     execs the real allowed utility with args passed through.
//     A command outside src/config/allowed-api.json is refused — this
//     is the ONLY sanctioned channel to herbstluftwm tooling.

import { createCLI } from "@bunli/core";
import { name, version, description } from "../package.json" with { type: "json" };

import { isAllowedUtility, allowedNames } from "./lib/config.js";
import { guardSuspended, isExempt } from "./lib/guard.js";
import { resolveUtility } from "./lib/wm.js";
import { runDaemon } from "./lib/daemon/server.js";
import { notifActionHandler } from "./commands/notif-action.js";
import { ALLOWED_API } from "./lib/config.js";

const OPERATOR_COMMANDS = [
    "suspend",
    "focus",
    "resume",
    "unsuspend",
    "review",
    "status",
    "complete",
];

const argv = process.argv.slice(2);
const verb = argv[0];

// ---- hidden internals ---------------------------------------------------
// the suspension daemon (spawned implicitly by suspend)
if (verb === "_daemon") {
    await runDaemon(argv[1] ?? "unknown");
    process.exit(0);
}
// the ONE-SHOT reentrant notification callback
if (verb === "_notif-action") {
    await notifActionHandler(argv[1] ?? "", argv[2] ?? "");
    process.exit(0);
}

// ---- the operator verbs + complete: bunli handles them ------------------
if (verb !== undefined && OPERATOR_COMMANDS.includes(verb)) {
    const cli = await createCLI({ name, version, description });
    const modules = {
        suspend: await import("./commands/suspend.js"),
        focus: await import("./commands/focus.js"),
        resume: await import("./commands/resume.js"),
        unsuspend: await import("./commands/unsuspend.js"),
        review: await import("./commands/review.js"),
        status: await import("./commands/status.js"),
        complete: await import("./commands/complete.js"),
    };
    for (const v of OPERATOR_COMMANDS) {
        cli.command((modules as any)[v].default);
    }
    await cli.run(argv);
    process.exit(0);
}

// ---- everything else: the wrap gateway ----------------------------------
const argvText = process.argv.slice(2).join(" ");

// --version / -v (before the gateway policy)
if (verb === "--version" || verb === "-v") {
    console.log(`hlwm ${version}`);
    process.exit(0);
}

// THE RECURSION GUARD: hlwm marks every process tree it spawns that
// could re-enter hlwm (the notification machinery, the daemon). If
// such a descendant tries to come back through the WRAP path
// (`hlwm <utility> ...`), that is a loop — refuse hard (exit 2). The
// operator verbs and the hidden internals stay reachable (the
// machinery needs them); only the utility exec is cut.
if (process.env.HLWMI_INNER === "1" && verb !== undefined && !isExempt(verb)) {
    console.error(
        `hlwmi: recursion guard — an hlwm-spawned process attempted 'hlwm ${argvText}' through the wrap path; refusing (a loop cannot be allowed)`,
    );
    process.exit(2);
}

// the gate (§2): while the lock is held, exit nonzero with the exact
// sentence — help/version stay exempt
if (!isExempt(verb)) {
    if (verb === undefined) {
        // bare `hlwm`: still gated (the §2 notice names the empty argv)
        const refused = await guardSuspended("");
        if (refused) process.exit(1);
    } else {
        const refused = await guardSuspended(argvText);
        if (refused) process.exit(1);
    }
}

// gateway policy: only allowed utilities are exec'd
const utility = verb !== undefined ? isAllowedUtility(verb) : undefined;
if (verb !== undefined && verb !== "help" && !utility) {
    console.error(
        `hlwmi: '${verb}' is not in the allowed api (allowed: ${allowedNames().join(", ")}) — this is the only sanctioned channel to herbstluftwm tooling`,
    );
    console.error(`see src/config/allowed-api.json; enrolled utilities: ${ALLOWED_API.allow.length}`);
    process.exit(2);
}

if (verb === undefined || verb === "help") {
    // root help: the gateway's surface
    console.log(`hlwmi — ${description}`);
    console.log("");
    console.log("operator verbs (always available):");
    console.log("  suspend [--ensure '<expr>'] [reason...]  take the agent lock (human only)");
    console.log("  focus                                    give the operator the live WM (agents frozen)");
    console.log("  resume                                   release the lock, no messaging");
    console.log("  unsuspend                                release the lock + tell sessions to proceed");
    console.log("  review                                   minimize dunst, re-show agent notifications");
    console.log("  status                                   lock state, refcount, owner, interrupted ids");
    console.log("  complete [prefix]                        the enrolled completion surface");
    console.log("");
    console.log(`wrapped utilities (args pass through): ${allowedNames().join(", ")}`);
    console.log(`while suspended, all other calls are refused with the §2 notice`);
    process.exit(0);
}

// exec the real utility — args pass through untouched. The config
// path is honored only when ABSOLUTE; a bare name resolves through
// resolveUtility (shim-skipping, absolute-only) — a bare config path
// plus a deployed shim would otherwise loop (the leak shape).
const utilityBin = utility!.path.startsWith("/")
    ? utility!.path
    : resolveUtility(utility!.name);
if (!utilityBin || !utilityBin.startsWith("/")) {
    console.error(
        `hlwmi: cannot resolve an absolute binary for '${utility!.name}' (a shim on PATH is skipped by design) — set the absolute path in src/config/allowed-api.json`,
    );
    process.exit(2);
}
const proc = Bun.spawn([utilityBin, ...argv.slice(1)], {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
});
process.exit(await proc.exited);
