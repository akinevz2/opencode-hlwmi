// src/lib/opencode-api.ts — the opencode HTTP surface.
//
// Every session fact comes from the running opencode server via the
// `opencode api` CLI (server at ~/.local/share/opencode) — NO
// filesystem scraping of session state (spec §4).

import { recordCall } from "./trace.js";

export interface OcSession {
    id: string;
    title: string;
    directory?: string;
    time: {
        created: number;
        updated?: number;
        busy?: number;
        idle?: number;
        viewed?: number;
    };
}

export interface OcSessionMeta {
    id: string;
    running: boolean;
    busy: boolean;
    created: number;
    updated: number;
    viewed: number;
}

export async function api(operation: string[], data?: string): Promise<{ ok: boolean; stdout: string; stderr: string } | null> {
    const args = ["api", ...operation];
    if (data !== undefined) args.push("--data", data);
    recordCall("opencode", args);
    const proc = Bun.spawn(["opencode", ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
    });
    const timer = setTimeout(() => proc.kill(), 20000);
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    clearTimeout(timer);
    return { ok: code === 0, stdout, stderr };
}

function parseEnvelope(stdout: string): any {
    try {
        const parsed = JSON.parse(stdout);
        return parsed?.data ?? parsed;
    } catch {
        return null;
    }
}

/** GET /api/session — all sessions (paginated: walk the cursor). */
export async function listSessions(): Promise<OcSession[]> {
    const sessions: OcSession[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 25; page++) {
        const r = await api(
            cursor
                ? ["get", "/api/session", "--param", `cursor=${cursor}`]
                : ["get", "/api/session"],
        );
        if (!r?.ok) break;
        const data = parseEnvelope(r.stdout);
        if (!data) break;
        sessions.push(...(Array.isArray(data) ? data : []));
        const next = data?.cursor?.next ?? null;
        if (!next) break;
        cursor = next;
    }
    return sessions;
}

/** GET /api/session/active — { sessionId: {type:"running"|...} }. */
export async function activeSessions(): Promise<Record<string, { type: string }>> {
    const r = await api(["get", "/api/session/active"]);
    if (!r?.ok) return {};
    return parseEnvelope(r.stdout) ?? {};
}

/** §4 ordering: oldest RUNNING first, most recently INTERACTED WITH last. */
export function orderSessions(meta: OcSessionMeta[]): OcSessionMeta[] {
    return [...meta].sort((a, b) => {
        if (a.running !== b.running) return a.running ? -1 : 1;
        return a.updated - b.updated;
    });
}

export interface SessionRecord extends OcSessionMeta {
    title: string;
    directory?: string;
}

export function sessionMeta(
    sessions: OcSession[],
    active: Record<string, { type: string }>,
): SessionRecord[] {
    return sessions
        .filter((s) => !!s.id)
        .map((s) => ({
            id: s.id,
            title: s.title,
            directory: s.directory,
            running: (active[s.id]?.type ?? "") === "running" || !!s.time.busy,
            busy: !!s.time.busy,
            created: s.time?.created ?? 0,
            updated: s.time?.updated ?? s.time?.created ?? 0,
            viewed: s.time?.viewed ?? 0,
        }));
}

/** POST /api/session/{id}/interrupt */
export async function interruptSession(sessionID: string): Promise<boolean> {
    const r = await api(["post", `/api/session/${sessionID}/interrupt`]);
    return !!r?.ok;
}

/** POST /api/session/{id}/synthetic — the "paused by the user" note. */
export async function sendSynthetic(sessionID: string, text: string): Promise<boolean> {
    const r = await api(["post", `/api/session/${sessionID}/synthetic`, JSON.stringify({ text })]);
    return !!r?.ok;
}

/** POST /api/session/{id}/prompt — the "user has approved continuation"
 *  message (unsuspend path only). */
export async function sendPrompt(sessionID: string, text: string): Promise<boolean> {
    const r = await api(["post", `/api/session/${sessionID}/prompt`, JSON.stringify({ parts: [{ type: "text", text }] })]);
    return !!r?.ok;
}
