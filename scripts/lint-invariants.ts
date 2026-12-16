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
            // name would hit an agentic shim and loop). SAME-LINE only:
            // generated bash template text is not a Bun argv.
            const lineText = lines[i];
            const bareUtil = lineText.match(
                /(?:Bun\.spawn(Sync)?\(\s*\[|hcRaw\()\s*"(herbstclient|herbstutil|herbctl)"/,
            );
            if (bareUtil) {
                failures.push(
                    `${rel}:${i + 1}: I2 — bare "${bareUtil[2]}" argv; resolve through resolveUtility() (absolute paths only)`,
                );
            }

            // I3 — a selfCommand-driven spawn must carry the HLWMI_INNER env
            if (/selfCommand\(/.test(window) && /Bun\.spawn(Sync)?\(/.test(window)) {
                const wide = lines.slice(i, Math.min(i + 14, lines.length)).join("\n");
                if (!wide.includes("HLWMI_INNER")) {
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

// I6 — the BUILD PROVENANCE (both binaries share one source of truth):
// the generated build-id.json must exist; BOTH entry files must import
// build-meta (the package.json version + build id baked in); the
// daemon's writeMeta must record the build; the gateway must assert
// daemonFreshnessWarning at the daemon touchpoints.
{
    const buildIdPath = path.join(ROOT, "src/generated/build-id.json");
    try {
        const buildId = JSON.parse(readFileSync(buildIdPath, "utf8"));
        if (!buildId.sha || buildId.sha === "unknown") {
            // tolerated pre-build; a real build rewrites it
            console.error("invariant lint: build-id.json not yet generated (run a build)");
        }
    } catch {
        failures.push("src/generated/build-id.json: I6 — MISSING (run the build; scripts/build-meta.ts writes it)");
    }

    const entries = [
        ["src/index.ts", "the gateway"],
        ["src/daemon-main.ts", "the daemon binary"],
    ] as const;
    for (const [entry, what] of entries) {
        const text = readFileSync(path.join(ROOT, entry), "utf8");
        if (!text.includes("build-meta")) {
            failures.push(`${entry}: I6 — ${what} must import lib/build-meta (the shared version provenance)`);
        }
    }
    const server = readFileSync(path.join(ROOT, "src/lib/daemon/server.ts"), "utf8");
    if (!server.includes("build: { ...BUILD }")) {
        failures.push("src/lib/daemon/server.ts: I6 — writeMeta must record the daemon's build (build: { ...BUILD })");
    }
    if (/DAEMON_VERSION\s*=\s*["']\d/.test(server)) {
        failures.push("src/lib/daemon/server.ts: I6 — never hardcode the version; use BUILD.version (package.json import)");
    }
    const touchpoints = ["src/commands/suspend.ts", "src/commands/resume.ts", "src/commands/unsuspend.ts", "src/commands/focus.ts"];
    for (const t of touchpoints) {
        const text = readFileSync(path.join(ROOT, t), "utf8");
        // the freshness assertion lives in the SHARED causal layer
        // (ensureDaemon/ensureDaemonForLift) — the touchpoints must
        // route through it, not reimplement the check
        if (!text.includes("ensureDaemon")) {
            failures.push(`${t}: I6 — the daemon touchpoint must acquire via ensureDaemon/ensureDaemonForLift (the shared build-freshness assertion lives there)`);
        }
    }
}

// I7 — NO EMPTY CATCH HANDLERS: a catch body containing nothing but
// comments is a masked error. Every catch must ACT (a call — the
// shared soft(context, e), console.error, a throw) — comments alone
// fail. Comment lines are stripped before the check.
{
    for (const file of walk(path.join(ROOT, "src"))) {
        const rel = path.relative(ROOT, file);
        if (rel === "lib/soft.ts") continue;
        const text = readFileSync(file, "utf8");
        const stripped = text.split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
        for (const m of stripped.matchAll(/catch\s*(?:\([^)]*\))?\s*\{([^}]*)\}/g)) {
            const body = m[1];
            const line = stripped.slice(0, m.index).split("\n").length;
            // a body ACTS when it calls, or decides (break/return X/
            // continue); a bare `return;`/comment-only swallow fails
            const decides = /\b(break|continue)\b|\breturn\s+\S|\bthrow\b|[\w.]+\s*\(/.test(body);
            if (!decides) {
                failures.push(`${rel}:${line}: I7 — empty catch handler; use the shared soft(context, e) (lib/soft.ts) or throw`);
            }
        }
    }
}

// I8 — NO NON-TERMINATING LOOPS (the determinism rule): `while :`,
// `while true`, `for (;;)` — in TS sources AND the generated bash
// templates (the strings live in the source text). All repetition is
// event-caused: hook streams, stdin message readers (blocking, EOF-
// terminating), timer callbacks, or the system watch binary.
{
    for (const file of [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "scripts"))]) {
        const rel = path.relative(ROOT, file);
        if (rel === SELF) continue;
        const text = readFileSync(file, "utf8");
        const stripped = text.split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
        for (const m of stripped.matchAll(/while\s*(:|true)\b|for\s*\(\s*;;\s*\)/g)) {
            const line = stripped.slice(0, m.index).split("\n").length;
            failures.push(`${rel}:${line}: I8 — non-terminating loop; every repetition must be event-caused (hooks, stdin messages, timers)`);
        }
    }
}

// I9 — NO DUPLICATE CONSUMER REGISTRATIONS: a duplicate name crashed
// the daemon at startup (the duplicate guard threw inside
// registerConsumers). The registry is process-global — the lint scans
// every consumer("ns:action" registration across the tree and fails
// on any repeated literal.
{
    const seen = new Map<string, string>();
    for (const file of [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "scripts"))]) {
        const rel = path.relative(ROOT, file);
        const text = readFileSync(file, "utf8");
        // comment lines stripped (the doc examples name consumers too)
        const stripped = text.split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
        for (const m of stripped.matchAll(/consumer(?:[<\w,\s>]*?)?\(\s*"([\w:-]+)"/g)) {
            const name = m[1];
            if (seen.has(name)) {
                failures.push(`${rel}:${stripped.slice(0, m.index).split("\n").length}: I9 — duplicate consumer '${name}' (first registered in ${seen.get(name)})`);
            } else {
                seen.set(name, `${rel}:${stripped.slice(0, m.index).split("\n").length}`);
            }
        }
    }
}

// I11 — NO DISCARDED AWAIT OUTCOMES: an expression-statement `await`
// of an OUTCOME-RETURNING call (hc, hcRaw, authedCall, daemonCall,
// dispatch, interruptSession, sendSynthetic, sendPrompt) discards the
// result — the "success announced before verified" class. The discard
// must be EXPLICIT (`void …`) to count as a decision; checked
// (`const r = …`/`if (!r)`) or returned pass.
{
    const outcomeCalls = /await\s+(?!void\b)(?:hc|hcRaw|authedCall|daemonCall|dispatch|interruptSession|sendSynthetic|sendPrompt)\s*\(/g;
    for (const file of [...walk(path.join(ROOT, "src")), ...walk(path.join(ROOT, "scripts"))]) {
        const rel = path.relative(ROOT, file);
        if (rel === SELF) continue;
        const text = readFileSync(file, "utf8");
        const stripped = text.split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
        for (const m of stripped.matchAll(outcomeCalls)) {
            // an expression STATEMENT only: the preceding non-space char
            // on the (trimmed) line must not be a return/assignment
            const lineStart = stripped.lastIndexOf("\n", m.index) + 1;
            const line = stripped.slice(lineStart, stripped.indexOf("\n", m.index));
            const before = line.slice(0, line.indexOf("await")).trim();
            if (before === "" && !line.includes("=") && !line.trim().startsWith("return")) {
                failures.push(`${rel}:${line}: I11 — discarded await outcome (${line.trim().slice(0, 60)}…); check it, assign it, or void it explicitly`);
            }
        }
    }
}

if (failures.length) {
    console.error(`invariant lint FAILED (${failures.length} violation${failures.length === 1 ? "" : "s"}):`);
    for (const f of failures) console.error(`  ${f}`);
    process.exit(1);
}
console.log(`invariant lint passed (${checked} files)`);
