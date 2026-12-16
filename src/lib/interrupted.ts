// src/lib/interrupted.ts — hlwmi's own ephemeral journal of the
// sessions it interrupted (the ids `status` lists and `unsuspend`
// notifies). NOT session state: never read from the opencode
// database — the API is the only session source of truth.

import { readJson, writeJson } from "./runtime.js";
import type { SessionRecord } from "./opencode-api.js";

const JOURNAL = "interrupted.json";

export interface InterruptedEntry {
    wid: string;
    title: string;
    interruptedAt: number;
    /** the backup "halt" was chosen — no auto-continue until the
     *  user submits a follow-up. */
    halted: boolean;
    /** parked on the `suspended` tag by the operator — skipped for
     *  resume notifications (spec §5). */
    parked?: boolean;
}

export async function loadJournal(): Promise<InterruptedEntry[]> {
    return readJson<InterruptedEntry[]>(JOURNAL, []);
}

export async function saveJournal(entries: InterruptedEntry[]): Promise<void> {
    await writeJson(JOURNAL, entries);
}

export async function markHalted(wid: string): Promise<void> {
    const entries = await loadJournal();
    const e = entries.find((x) => x.wid === wid);
    if (e) e.halted = true;
    await saveJournal(entries);
}

export async function clearJournal(): Promise<void> {
    await saveJournal([]);
}

export async function journalWids(): Promise<string[]> {
    return (await loadJournal()).map((e) => e.wid);
}
