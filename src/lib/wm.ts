// src/lib/wm.ts — the herbstclient spawn layer (hlwmi's gateway floor).
//
// Fail-soft everywhere (the dots wrapper convention): a failed
// herbstclient call (missing object, vanished window) resolves null
// instead of throwing. The 5-second timeout is the dots convention —
// a hung WM may never wedge the CLI.
//
// RECURSION INVARIANT (compile-time linted — scripts/lint-invariants.ts):
// the wrapped utilities are NEVER spawned through PATH-resolved bare
// names. If an agentic-session shim named `herbstclient` ever sat on
// this process's PATH, a bare-name spawn would route back into hlwm —
// the exact loop shape of the 2026-12-16 CPU leak. Every utility
// spawn goes through resolveUtility(): absolute candidate paths
// first, `command -v` fallback once, cached.
//
// Single-value reads go straight to herbstclient (the AGENTS.md rule);
// no hardcoded WM-reported values.

import { recordCall } from "./trace.js";
import { readlinkSync, statSync } from "node:fs";
import path from "node:path";
import { soft } from "./soft.js";

/** The lock attribute (see LOCK_ATTR note below). */
export const HERBSTCLIENT = "herbstclient";

/** The absolute-path resolution table — the ONLY legal way hlwmi
 *  spawns a wrapped utility (the lint forbids bare-name argv). */
const UTILITY_CANDIDATES: Record<string, string[]> = {
    herbstclient: ["/usr/bin/herbstclient", "/bin/herbstclient"],
    herbstutil: [`${process.env.HOME}/.bun/bin/herbstutil`, "/usr/local/bin/herbstutil"],
    herbctl: [`${process.env.HOME}/.local/bin/herbctl`],
};

const resolvedCache = new Map<string, string>();

/** Is this candidate a SHIM (a link into the hlwm shim set)? An
 *  agentic shim on PATH must never be resolved INTO — hlwm spawning
 *  a shim that routes back into hlwm is the leak shape. */
function isShimPath(p: string): boolean {
    // follow the link chain (≤ 8 hops): a hop named hlwm-shim (or a
    // hlwm-prefixed link NAME) means the candidate is a shim
    let cur = p;
    for (let i = 0; i < 8; i++) {
        let target: string | null = null;
        try {
            target = readlinkSync(cur);
        } catch {
            break; // not a symlink — a real file
        }
        if (path.basename(target) === "hlwm-shim") {
            return true;
        }
        cur = path.isAbsolute(target) ? target : path.resolve(path.dirname(cur), target);
    }
    return false;
}

/** Resolve a wrapped utility to an ABSOLUTE path (candidates first —
 *  SHIM CANDIDATES ARE SKIPPED — then one `command -v`, also
 *  shim-skipped; cached). Never returns a bare name or a shim. */
export function resolveUtility(name: string): string | null {
    const cached = resolvedCache.get(name);
    if (cached) return cached;
    for (const candidate of UTILITY_CANDIDATES[name] ?? []) {
        try {
            // SYNC existence check (statSync): Bun.file().exists()
            // returns a PROMISE — used bare it is always truthy, so a
            // nonexistent later candidate (e.g. /usr/local/bin/…) was
            // returned and the spawn died with ENOENT.
            const exists = statSync(candidate).isFile();
            if (exists && !isShimPath(candidate)) {
                resolvedCache.set(name, candidate);
                return candidate;
            }
        } catch (e) { soft("try the next", e); }
    }
    // one-shot fallback (the toolchain may live elsewhere)
    const proc = Bun.spawnSync(["bash", "-c", `command -v ${name} 2>/dev/null`], {
        stdout: "pipe", stderr: "ignore", stdin: "ignore",
    });
    const out = proc.stdout.toString().trim();
    if (proc.exitCode === 0 && out.startsWith("/") && !isShimPath(out)) {
        resolvedCache.set(name, out);
        return out;
    }
    return null;
}

/** The WM attribute carrying the agent lock (single source of truth
 *  in the WM itself). This hlwm build has no `my` object, so the
 *  spec's `my.hlwmi_lock` lands as the root-level custom attribute
 *  `my_hlwmi_lock` (same semantics: string, "" = unlocked). */
export const LOCK_ATTR = "my_hlwmi_lock";

export interface HcResult {
    ok: boolean;
    stdout: string;
    stderr: string;
    code: number;
}

export async function hc(...args: string[]): Promise<HcResult | null> {
    // I2: NO bare-name fallback — a PATH-resolved herbstclient could be
    // an agentic shim (the recursion shape). Unresolvable = THROW.
    const bin = resolveUtility(HERBSTCLIENT);
    if (!bin) throw new Error("the herbstclient binary is unresolvable (the WM is unreachable)");
    return hcRaw(bin, args);
}

export async function hcRaw(
    file: string,
    args: string[],
    timeoutMs = 5000,
): Promise<HcResult | null> {
    const proc = Bun.spawn([file, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HERBSTCLIENT_ALWAYS_SPAWN: "1" },
    });
    recordCall(file, args);
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    clearTimeout(timer);
    if (code === null) return null;
    return { ok: code === 0, stdout, stderr, code };
}

/** Read a single attribute (single-value read → herbstclient directly). */
export async function readAttr(path: string): Promise<string | null> {
    const r = await hc("get_attr", path);
    if (!r?.ok) return null;
    return r.stdout.trim();
}

/** Ensure the lock attribute exists (idempotent). */
export async function ensureLockAttr(): Promise<void> {
    const existing = await readAttr(LOCK_ATTR);
    if (existing !== null) return;
    const created = await hc("new_attr", "string", LOCK_ATTR);
    if (!created?.ok && (await readAttr(LOCK_ATTR)) === null) {
        throw new Error(`the lock attribute creation failed: ${created?.stderr?.trim() ?? "unreachable"}`);
    }
}

/** The lock value: "<owner>#<refcount>" e.g. "operator:kine#2";
 *  "" (the empty default) = unlocked. */
export function parseLock(value: string): {
    owner: string;
    username: string;
    refcount: number;
} | null {
    if (!value) return null;
    const m = value.match(/^(.*)#(\d+)$/);
    if (!m) return { owner: value, username: "", refcount: 1 };
    const owner = m[1];
    const username = owner.startsWith("operator:") ? owner.slice("operator:".length) : owner;
    return { owner, username, refcount: Number(m[2]) || 1 };
}

/** The locking PID is recorded alongside the lock (dead-PID warning
 *  surface for `status`): attr my_hlwmi_lock_pid. */
export const LOCK_PID_ATTR = "my_hlwmi_lock_pid";

export async function readLockPid(): Promise<number | null> {
    const v = await readAttr(LOCK_PID_ATTR);
    if (v === null || v === "") return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
}

export function pidAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e: any) {
        return e?.code === "EPERM";
    }
}

/** Enumerate every managed window with its title/class/tag — the
 *  attr tree read (LIST read), one `attr clients.<win>` walk. */
export interface ClientInfo {
    winid: string;
    title: string;
    klass: string;
    tag: string;
    pgid?: number | null;
    urgent: boolean;
    minimized: boolean;
    pid: number | null;
}

export async function listClients(): Promise<ClientInfo[]> {
    const root = await hc("attr", "clients");
    if (!root?.ok) return [];
    const winids = root.stdout
        .split("\n")
        .map((l) => l.trim().replace(/\.$/, ""))
        .filter((l) => /^0x[0-9a-fA-F]+$/.test(l));
    const clients: ClientInfo[] = [];
    for (const winid of winids) {
        const a = await hc("attr", `clients.${winid}`);
        if (!a?.ok) continue;
        const get = (name: string): string => {
            const line = a.stdout.split("\n").find((l) => new RegExp(`\\b${name}\\s*=`).test(l));
            if (!line) return "";
            // hlwm quotes string attr values ("…") — strip them (a
            // quoted klass never equals the bare class name: the
            // observer's findOwnWindow missed every match)
            const value = line.split("=").slice(1).join("=").trim();
            return value.replace(/^"(.*)"$/, "$1");
        };
        clients.push({
            winid,
            title: get("title"),
            klass: get("class"),
            tag: get("tag"),
            urgent: get("urgent") === "true",
            minimized: get("minimized") === "true",
            pid: Number(get("pid")) || null,
            pgid: Number(get("pgid")) || null,
        });
    }
    return clients;
}

/** The opencode client windows: hlwm titles them "OC | <session title>". */
export const OPENCODE_TITLE_PREFIX = "OC | ";

/** Best-effort window match for a session title (title may be
 *  undefined — the API omits it for some sessions; fall back to a
 *  prefix match on the "OC | " window-title marker). */
export function matchWindowForTitle(clients: ClientInfo[], sessionTitle: string | undefined): ClientInfo | null {
    const title = typeof sessionTitle === "string" ? sessionTitle : "";
    if (title) {
        const needle = title.slice(0, 24).toLowerCase();
        const exact = clients.find((c) => c.title.toLowerCase().includes(needle));
        if (exact) return exact;
    }
    // untitled session: any opencode-marked client (the "OC | " prefix)
    return clients.find((c) => c.title.startsWith(OPENCODE_TITLE_PREFIX)) ?? null;
}
