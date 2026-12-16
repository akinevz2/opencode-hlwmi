// scripts/witness.ts — the COMPILE-TIME completion witness (§1).
//
// At build time each allowed utility's completion surface is
// witnessed (executed!) and enrolled into the binary:
//
//   herbstclient  list_commands output (subcommand names + args)
//   herbstutil    CLI parser walk (--help surface: subcommands + flags)
//   herbctl       bunli-generated completion spec (completions --internal
//                 / --help walk)
//
// Modes:
//   bun scripts/witness.ts write   → regenerate src/completions/generated.ts
//   bun scripts/witness.ts check   → FAIL if a witness changed or a
//                                    utility is missing (the build hook)
//
// The build hook runs `check`; `make completions` runs `write`.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { soft } from "../src/lib/soft.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GENERATED = path.join(ROOT, "src/completions/generated.ts");

interface AllowedUtility {
    name: string;
    path: string;
    completions: { method: string; witness: string[] };
}

const allowedApi = JSON.parse(
    await Bun.file(path.join(ROOT, "src/config/allowed-api.json")).text(),
);

interface Enrolled {
    utility: string;
    method: string;
    subcommands: string[];
    flags: string[];
    attributes?: string[];
    others: string[];
    witnessedAt: string;
}

async function run(cmd: string[], timeoutMs = 10000): Promise<string | null> {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [stdout, code] = await Promise.all([
        new Response(proc.stdout).text(),
        proc.exited,
    ]);
    clearTimeout(timer);
    return code === 0 ? stdout : null;
}

// ---- herbstclient: list_commands (subcommand names + args) -------------
async function witnessHerbstclient(u: AllowedUtility): Promise<Enrolled> {
    const out = await run([u.path, "list_commands"]);
    if (out === null) throw new Error(`witness failed: ${u.name} list_commands did not run`);
    const subcommands = out.split("\n").map((s) => s.trim()).filter(Boolean);
    return {
        utility: u.name,
        method: u.completions.method,
        subcommands,
        flags: [],
        others: [],
        witnessedAt: new Date().toISOString(),
    };
}

// ---- herbstutil / herbctl: CLI help walk (subcommands + flags) ---------
function parseHelp(text: string): { subcommands: string[]; flags: string[]; others: string[] } {
    const subcommands: string[] = [];
    const flags: string[] = [];
    const others: string[] = [];
    let inArgs = false;
    for (const raw of text.split("\n")) {
        const line = raw.trimEnd();
        if (/^(ARGUMENTS|COMMANDS|SUBCOMMANDS):?$/i.test(line)) { inArgs = true; continue; }
        if (/^(FLAGS|OPTIONS|GLOBAL FLAGS|GLOBAL OPTIONS):?$/i.test(line)) { inArgs = false; continue; }
        if (/^(DESCRIPTION|USAGE|VERSION|EXAMPLES|ENVIRONMENT):?/i.test(line)) { inArgs = false; continue; }
        if (inArgs) {
            const m = line.trim().match(/^(\S+)/);
            if (m && /^[a-z][\w-]*$/i.test(m[1])) subcommands.push(m[1]);
        }
        for (const f of line.matchAll(/(?:^|\s)(--[a-z][\w-]*|-[a-zA-Z])(?=\s|,|$)/g)) {
            flags.push(f[1]);
        }
    }
    return { subcommands: [...new Set(subcommands)], flags: [...new Set(flags)], others };
}

async function witnessHelp(u: AllowedUtility): Promise<Enrolled> {
    let out = await run([u.path, "--help"]);
    if (out === null) throw new Error(`witness failed: ${u.name} --help did not run`);
    // bunli CLIs (herbstutil) may print the help as JSON {data:{text}} —
    // unwrap to the text surface before the walk
    try {
        const j = JSON.parse(out);
        if (j?.data?.text) out = String(j.data.text);
    } catch {
        /* plain help text */
    }
    const parsed = parseHelp(out);
    // bunli CLIs print subcommands as a top list — walk one more level
    // (the verb surface) so `hlwm complete` sees the whole API.
    const subcommands: string[] = [...parsed.subcommands];
    for (const verb of parsed.subcommands.slice(0, 40)) {
        let verbHelp = await run([u.path, verb, "--help"]);
        if (verbHelp) {
            try {
                const j = JSON.parse(verbHelp);
                if (j?.data?.text) verbHelp = String(j.data.text);
            } catch (e) { soft("plain help text", e); }
            const p = parseHelp(verbHelp);
            subcommands.push(...p.subcommands);
        }
    }
    return {
        utility: u.name,
        method: u.completions.method,
        subcommands: [...new Set(subcommands)],
        flags: parsed.flags,
        others: parsed.others,
        witnessedAt: new Date().toISOString(),
    };
}

// ---- herbctl: the bunli-generated completion spec ----------------------
async function witnessHerbctl(u: AllowedUtility): Promise<Enrolled> {
    const internal = await run([u.path, "completions", "--internal"]);
    const subcommands: string[] = [];
    const flags: string[] = [];
    let method = u.completions.method;
    if (internal) {
        try {
            const json = JSON.parse(internal);
            method = "bunli-generated";
            for (const c of json.commands ?? []) {
                if (c.name) subcommands.push(c.name);
                flags.push(...(c.flags ?? []));
                subcommands.push(...(c.tokens ?? []));
            }
        } catch {
            /* fall through to the help walk */
        }
    }
    if (!subcommands.length) {
        const fallback = await witnessHelp(u);
        return { ...fallback, method };
    }
    return {
        utility: u.name,
        method,
        subcommands: [...new Set(subcommands)],
        flags: [...new Set(flags)],
        others: [],
        witnessedAt: new Date().toISOString(),
    };
}

async function witness(): Promise<Enrolled[]> {
    const enrolled: Enrolled[] = [];
    for (const u of allowedApi.allow as AllowedUtility[]) {
        let e: Enrolled;
        if (u.completions.method === "hlwm-native") e = await witnessHerbstclient(u);
        else if (u.completions.method === "bunli-generated") e = await witnessHerbctl(u);
        else e = await witnessHelp(u);
        enrolled.push(e);
        console.error(`witnessed ${u.name}: ${e.subcommands.length} subcommands, ${e.flags.length} flags`);
    }
    return enrolled;
}

const HEADER =
    "// src/completions/generated.ts — the ENROLLED completion surface.\n" +
    "// GENERATED by scripts/witness.ts (make completions / the build hook):\n" +
    "// DO NOT HAND-EDIT. Checked in; the build FAILS if a witness changes\n" +
    "// or a utility is missing (spec §1).\n\n";

function render(enrolled: Enrolled[]): string {
    return (
        HEADER +
        `export interface EnrolledCompletion {
    utility: string;
    method: string;
    subcommands: string[];
    flags: string[];
    attributes?: string[];
    others: string[];
    witnessedAt: string;
}

export const ENROLLED: EnrolledCompletion[] = ${JSON.stringify(enrolled, null, 2)};
`
    );
}

async function currentGenerated(): Promise<Enrolled[] | null> {
    try {
        const text = await Bun.file(GENERATED).text();
        const m = text.match(/export const ENROLLED[^=]*= (\[[\s\S]*\]);/);
        return m ? (JSON.parse(m[1]) as Enrolled[]) : null;
    } catch {
        return null;
    }
}

const mode = process.argv[2] ?? "check";
if (mode === "write") {
    const enrolled = await witness();
    await Bun.$`mkdir -p ${path.dirname(GENERATED)}`.quiet();
    await Bun.write(GENERATED, render(enrolled));
    console.log(`enrolled ${enrolled.length} utility completion surface(s) → ${GENERATED}`);
} else {
    // check mode: the build FAILS if a witness changed or a utility is missing
    const expected = await witness(); // throws if a utility is missing
    const enrolled = (await currentGenerated()) ?? [];
    const sig = (e: Enrolled) => JSON.stringify([e.utility, e.subcommands, e.flags]);
    const have = new Map(enrolled.map((e) => [e.utility, sig(e)]));
    const failures: string[] = [];
    for (const e of expected) {
        if (!have.has(e.utility)) failures.push(`utility ${e.utility} is missing from generated.ts`);
        else if (have.get(e.utility) !== sig(e))
            failures.push(`witness for ${e.utility} changed — run 'make completions' to re-enroll`);
    }
    if (failures.length) {
        console.error("completion witness check FAILED:");
        for (const f of failures) console.error(`  ${f}`);
        process.exit(1);
    }
    console.log("completion witness check passed");
}
