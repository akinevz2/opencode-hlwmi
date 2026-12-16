// src/lib/soft.ts — the ONE shared silent-failure handler.
//
// The rigorize invariant: NO EMPTY CATCH HANDLERS. Every catch that
// legitimately swallows an error (the dots fail-soft convention) must
// route through HERE — the failure is recorded on the trace journal
// (visible via HLWMI_TRACE) and stderr under HLWMI_DEBUG, never
// silently dropped. A bare `catch {}` fails the invariant lint (I7).
//
//   try { … } catch (e) { soft("placeBottomRight geometry", e); }

import { recordCall } from "./trace.js";

export function soft(context: string, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    recordCall("soft:" + context, [message]);
    if (process.env.HLWMI_DEBUG) {
        console.error(`[soft] ${context}: ${message}`);
    }
}

/** The thrown-shape for the exception-first policy: when a resource
 *  resolution hits a nil/empty value, THROW this — never fall back. */
export class ResolutionError extends Error {
    constructor(what: string) {
        super(`resolution failed: ${what}`);
        this.name = "ResolutionError";
    }
}
