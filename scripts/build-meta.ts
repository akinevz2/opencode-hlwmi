// scripts/build-meta.ts — the build provenance generator (v0.3.0).
//
// Writes src/generated/build-id.json (git sha + build timestamp) ONCE
// per build, BEFORE either binary compiles. Both artifacts (hlwm and
// hlwm-daemon) import src/lib/build-meta.ts, which reads that file —
// so two binaries built by the SAME build carry the SAME build id,
// and a stale daemon (built from an earlier commit) is DETECTED at
// invocation: the CLI compares its own build id against the daemon's
// (daemon.json .build) and refuses/warns on mismatch.
//
// The generated file is COMMITTED (a fresh checkout without a build
// still carries the last release's id; the build always rewrites it).

import path from "node:path";
import { soft } from "../src/lib/soft.js";

const ROOT = path.resolve(import.meta.dir, "..");
const OUT = path.join(ROOT, "src/generated/build-id.json");

let sha = "unknown";
try {
    const proc = Bun.spawnSync(["git", "rev-parse", "--short=12", "HEAD"], {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "ignore",
        stdin: "ignore",
    });
    if (proc.exitCode === 0) sha = proc.stdout.toString().trim();
} catch (e) { soft("no git — keep unknown", e); }
const builtAt = new Date().toISOString();

await Bun.$`mkdir -p ${path.dirname(OUT)}`.quiet();
await Bun.write(
    OUT,
    JSON.stringify({ sha, builtAt }, null, 2) + "\n",
);
console.log(`build meta: ${sha} @ ${builtAt}`);
