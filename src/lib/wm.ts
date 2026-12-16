// src/lib/wm.ts — the herbstclient spawn layer (hlwmi's gateway floor).
//
// Fail-soft everywhere (the dots wrapper convention): a failed
// herbstclient call (missing object, vanished window) resolves null
// instead of throwing. The 5-second timeout is the dots convention —
// a hung WM may never wedge the CLI.
//
// Single-value reads go straight to herbstclient (the AGENTS.md rule);
// no hardcoded WM-reported values.

import { recordCall } from "./trace.js";

export const HERBSTCLIENT = "herbstclient";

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
    return hcRaw(HERBSTCLIENT, args);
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
    await hc("new_attr", "string", LOCK_ATTR);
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
            return line.split("=").slice(1).join("=").trim();
        };
        clients.push({
            winid,
            title: get("title"),
            klass: get("class"),
            tag: get("tag"),
            urgent: get("urgent") === "true",
            minimized: get("minimized") === "true",
            pid: Number(get("pid")) || null,
        });
    }
    return clients;
}

/** The opencode client windows: hlwm titles them "OC | <session title>". */
export const OPENCODE_TITLE_PREFIX = "OC | ";

/** Best-effort window match for a session title. */
export function matchWindowForTitle(clients: ClientInfo[], sessionTitle: string): ClientInfo | null {
    const needle = sessionTitle.slice(0, 24).toLowerCase();
    return (
        clients.find((c) => c.title.toLowerCase().includes(needle)) ??
        clients.find((c) => c.title.startsWith(OPENCODE_TITLE_PREFIX)) ??
        null
    );
}
