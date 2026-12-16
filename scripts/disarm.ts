// scripts/disarm.ts — the debug runner for the library-level disarm.
//
//   bun scripts/disarm.ts [--dunst] [reason...]
//
// NOT part of either shipped artifact: this script exists so a
// debugging agent (or the operator's shell) can correctly disarm a
// suspension daemon during development without inventing ad-hoc
// cleanup. The full procedure (authenticated lift → signal fallback →
// verification sweep) lives in src/lib/daemon/disarm.ts.

import { disarmDaemon, disarmCallerLabel } from "../src/lib/daemon/disarm.js";

const args = process.argv.slice(2);
const clearDunst = args.includes("--dunst");
const reason = args.filter((a) => a !== "--dunst").join(" ") || "(no reason given)";

console.log(`${disarmCallerLabel()}: disarming — reason: ${reason}`);
const report = await disarmDaemon({ clearDunst });
for (const step of report.steps) console.log(`  - ${step}`);
console.log(
    `result: daemonWasAlive=${report.daemonWasAlive} lockCleared=${report.lockCleared}` +
        (report.buildWarning ? `\n  build note: ${report.buildWarning}` : ""),
);
process.exit(report.lockCleared ? 0 : 1);
