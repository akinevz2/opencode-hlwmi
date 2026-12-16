// src/lib/guard.ts — the suspended gate.
//
// While my_hlwmi_lock is non-empty, EVERY `hlwm <anything>` call
// outside the exempt operator verbs:
//   a) exits nonzero,
//   b) prints EXACTLY the §2 sentence (full argv as typed),
//   c) scans opencode sessions for ACTIVE ones and marks each client
//      urgent (window urgent flag; the clients are NOT moved).

import { lockedNow, whichOpencodeClients } from "./probe.js";
import { suspendedMessage, GUARD_EXEMPT } from "./suspend-message.js";
import { listClients, hc } from "./wm.js";

export { GUARD_EXEMPT };

export function isExempt(verb: string | undefined): boolean {
    return verb !== undefined && GUARD_EXEMPT.has(verb);
}

/** The gate for the wrap path. Returns true if the call was refused
 *  (caller exits nonzero); false = proceed. */
export async function guardSuspended(argvText: string): Promise<boolean> {
    const state = await lockedNow();
    if (!state) return false;
    console.log(suspendedMessage(argvText, state.username));
    // c) mark active-session clients urgent — never move them
    await markActiveUrgent();
    return true;
}

async function markActiveUrgent(): Promise<void> {
    const clients = await listClients();
    for (const c of await whichOpencodeClients(clients)) {
        // best effort: urgent flag only, no movement (spec §2c)
        void await hc("set_attr", `clients.${c.winid}.urgent`, "true"); // best-effort marking
    }
}
