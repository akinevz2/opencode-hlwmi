// scripts/lint-invariants.ts — the COMPILE-TIME recursion/leak lint.
//
// The 2026-12-16 CPU leak (hundreds of `hlwm herbstclient get_attr`
// processes in a tight spawn loop) was a recursion shape: something
// routed a wrapped utility back through the gateway. These invariants
// are now ASSERTED AT BUILD TIME — a violating tree fails the build
// (wired into `make build` via the check target) — instead of being
// discovered as a session-killing loop at runtime.
//
// Invariants over src/ + scripts/ (excluding tests):
//   I1  NO spawn (Bun.spawn/Bun.spawnSync) whose argv[0] is the bare
//       literal "hlwm" — a self re-entry must go through selfCommand()
//       (which carries the HLWMI_INNER marker env), never a raw name.
//   I2  NO spawn whose argv[0] is a bare wrapped-utility name
//       (herbstclient/herbstutil/herbctl) — utilities go through
//       resolveUtility() (absolute paths only; a PATH-resolved bare
//       name would hit an agentic shim and loop).
//   I3  Every spawn site that re-enters hlwm (selfCommand callers)
//       MUST set HLWMI_INNER in its env — grep-checked per call site:
//       the spawn object must mention HLWMI_INNER within 6 lines.
//   I4  The GENERATED shim (src/scripts/shim.ts) must contain the
//       HLWMI_INNER loop guard, must not use awk, and must end with
//       the direct real-binary exec.
//   I5  NO source file may remove/clear the HLWMI_INNER env anywhere
//       (delete process.env.HLWMI_INNER patterns).

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { shimScript } from "../src/scripts/shim.js";

const ROOT = path.resolve(import.meta.dir, "..");
const SRC_DIRS = [path.join(ROOT, "src"), path.join(ROOT, "scripts")];
const SELF = path.join("scripts", "lint-invariants.ts");

const failures: string[] = [];
let checked = 0;

function* walk(dir: string): Generator<string> {
    for (const entry of readdirSync(dir)) {
        const full = path.join(dir, entry);
        const st = statSync(full);
        if (st.isDirectory()) {
            if (entry === "node_modules" || entry === "dist" || entry === ".git") continue;
            yield* walk(full);
        } else if (/\.(ts|js)$/.test(entry) && !/\.(test|spec)\.ts$/.test(entry)) {
            yield full;
        }
    }
}

const SPAWN_RE = /Bun\.spawn(Sync)?\(/g;

for (const dir of SRC_DIRS) {
    for (const file of walk(dir)) {
        const rel = path.relative(ROOT, file);
        if (rel === SELF) continue; // this file names the patterns it bans
        const text = readFileSync(file, "utf8");
        const lines = text.split("\n");
        checked++;

        // I5 — HLWMI_INNER must never be cleared
        if (/delete\s+process\.env\.HLWMI_INNER|env\s*=\s*\{[^}]*\.(?:delete|omit)/.test(text)) {
            failures.push(`${rel}: I5 — HLWMI_INNER must never be cleared`);
        }

        for (let i = 0; i < lines.length; i++) {
            if (!/Bun\.spawn(Sync)?\(|hcRaw\(|selfCommand\(/.test(lines[i])) continue;
            // the spawn site's argv context (the statement may span lines)
            const window = lines.slice(i, Math.min(i + 8, lines.length)).join("\n");

            // I1 — bare "hlwm" argv[0]
            if (/Bun\.spawn(Sync)?\(\s*\[\s*"hlwm"/.test(window) || /spawnSelfDetached\(/.test(lines[i])) {
                if (/Bun\.spawn(Sync)?\(\s*\[\s*"hlwm"/.test(window)) {
                    failures.push(`${rel}:${i + 1}: I1 — bare "hlwm" argv; use selfCommand() (the HLWMI_INNER-marked path)`);
                }
            }

            // I2 — bare wrapped-utility argv[0] (direct or via the
            // spawn-file argument of hcRaw/Bun.spawn — a bare PATH
            // name would hit an agentic shim and loop)
            const bareUtil = window.match(
                /(?:Bun\.spawn(Sync)?\(\s*\[|hcRaw\()\s*"(herbstclient|herbstutil|herbctl)"/,
            );
            if (bareUtil) {
                failures.push(
                    `${rel}:${i + 1}: I2 — bare "${bareUtil[2]}" argv; resolve through resolveUtility() (absolute paths only)`,
                );
            }

            // I3 — a selfCommand-driven spawn must carry the HLWMI_INNER env
            if (/selfCommand\(/.test(window) && /Bun\.spawn(Sync)?\(/.test(window)) {
                if (!window.includes("HLWMI_INNER")) {
                    failures.push(
                        `${rel}:${i + 1}: I3 — a selfCommand spawn must set env HLWMI_INNER=1 (the recursion guard's marker)`,
                    );
                }
            }
        }
    }
}

// I4 — the GENERATED shim (not the generator source): the emitted
// script must guard on HLWMI_INNER, never use awk, and end with the
// direct real-binary exec.
{
    const shim = shimScript();
    if (!shim.includes('HLWMI_INNER:-}" = "1"')) {
        failures.push("shim (generated): I4 — the shim must guard on HLWMI_INNER (the loop breaker)");
    }
    if (/^\s*[^#\s].*\bawk\b|[^#\n]\bawk\b/.test(shim.replace(/^[ \t]*#.*$/gm, ""))) {
        failures.push("shim (generated): I4 — no awk in the shim (dots quirk #10)");
    }
    if (!shim.trimEnd().endsWith('exec "$REAL" "$@"')) {
        failures.push("shim (generated): I4 — the shim must end with the direct real-binary exec");
    }
    if (!shim.includes("hlwmi_agentic")) {
        failures.push("shim (generated): I4 — the agentic detection must be present");
    }
}

if (failures.length) {
    console.error(`invariant lint FAILED (${failures.length} violation${failures.length === 1 ? "" : "s"}):`);
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
}
console.log(`invariant lint passed (${checked} files)`);
