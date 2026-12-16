// src/lib/resources/predicates.ts — the filtering predicates for the
// effecting functions (the ignore-list's replacement).
//
// An effecting function (interruptAll, continuation, …) takes a
// TAIL-POSITION VARARGS of Predicates; the fold removes matching
// targets ONE AT A TIME — each mutation PRINTED to the caller's
// console in detail (what matched, which predicate, what was
// removed/kept). The intended single argument: a predicate removing
// the caller's own window (the currently focused TUI) — mis-
// identifying it scores a SELF-INTERRUPT (the score must stay 0).
//
//   await interruptAll(...notSelf());   // touch everyone but me
//   await interruptAll();               // touch everyone (default: no
//                                       // predicates = no removals)

import { SessionClient } from "./session-client.js";

/** A predicate: the client + the verdict + the printed reason. */
export interface PredicateVerdict {
    keep: boolean;
    why: string;
}
export type ClientPredicate = (c: SessionClient) => PredicateVerdict | Promise<PredicateVerdict>;

/** Remove the CALLER'S OWN window (the currently focused TUI at the
 *  predicate's evaluation — the one the user pointed at). A self
 *  match SCORES (the self-interrupt counter). */
export function notSelf(): ClientPredicate {
    return async (c) => {
        const self = await focusedWid();
        if (c.wid === self) {
            console.log(`[filter] ${c.wid} (${c.title()}) matches notSelf — removing: the caller's own window (the currently focused TUI)`);
            return { keep: false, why: "the caller's own window (self)" };
        }
        return { keep: true, why: `not the focused window (${c.wid} ≠ ${self ?? "?"})` };
    };
}

/** Remove by the title substring (the manual curation shape). */
export function notTitle(substr: string): ClientPredicate {
    return async (c) => {
        const hit = c.title().toLowerCase().includes(substr.toLowerCase());
        return hit
            ? { keep: false, why: `the title contains '${substr}'` }
            : { keep: true, why: `the title does not contain '${substr}'` };
    };
}

/** Remove by the exact wid. */
export function notWid(wid: string): ClientPredicate {
    return async (c) => (c.wid === wid
        ? { keep: false, why: `the exact wid ${wid}` }
        : { keep: true, why: `not ${wid}` });
}

/** The FILTER: run the predicates over the candidates ONE AT A TIME,
 *  printing every verdict (the mutation trace). */
export async function filterClients(
    clients: SessionClient[],
    ...predicates: ClientPredicate[]
): Promise<SessionClient[]> {
    const kept: SessionClient[] = [];
    for (const c of clients) {
        let keep = true;
        for (const p of predicates) {
            const v = await (p(c) as any);
            console.log(`[filter] ${c.wid} (${c.title()}): ${v.keep ? "KEPT" : "REMOVED"} — ${v.why}`);
            if (!v.keep) { keep = false; break; }
        }
        if (keep) kept.push(c);
    }
    return kept;
}

async function focusedWid(): Promise<string | null> {
    const { hc } = await import("../wm.js");
    const r = await hc("attr", "clients.focus.winid");
    return r?.ok ? r.stdout.trim() : null;
}
