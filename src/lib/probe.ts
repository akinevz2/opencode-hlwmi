// src/lib/probe.ts — the read-side helpers the guard and status share.
//
// Kept separate from lock.ts so the hot guard path imports no write
// machinery (and so tests can stub the session scan cheaply).

import { readState } from "./lock.js";
import { activeSessions, listSessions, sessionMeta, type SessionRecord } from "./opencode-api.js";
import { OPENCODE_TITLE_PREFIX, type ClientInfo } from "./wm.js";

/** The lock, or null when unlocked (the fail-soft shape). */
export async function lockedNow(): Promise<{ raw: string; username: string; refcount: number } | null> {
    const s = await readState();
    return s.locked ? { raw: s.raw, username: s.username, refcount: s.refcount } : null;
}

/** Opencode client windows: hlwm titles them "OC | <session title>". */
export function whichOpencodeClients(clients: ClientInfo[]): ClientInfo[] {
    return clients.filter((c) => c.title.startsWith(OPENCODE_TITLE_PREFIX));
}

export async function scanSessions(): Promise<SessionRecord[]> {
    const [sessions, active] = await Promise.all([listSessions(), activeSessions()]);
    return sessionMeta(sessions, active);
}

/** §4 ordering: oldest RUNNING first, most recently INTERACTED WITH last. */
export function ordered(records: SessionRecord[]): SessionRecord[] {
    return [...records].sort((a, b) => {
        if (a.running !== b.running) return a.running ? -1 : 1;
        return a.updated - b.updated;
    });
}
