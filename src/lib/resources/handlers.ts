// src/lib/resources/handlers.ts — the DECLARATIVE consumer registry.
//
// Every operation is a NAMED-NAMESPACE:ACTION consumer — registered
// once, dispatched by name. The daemon's socket ops, the startup
// sequences and the CLI's causal acquisitions are all registry
// entries (no if-ladders: the STRUCTURE is the data).
//
//   consumer("daemon:ping", async ({ socket }) => reply(socket, …));
//   await dispatch("daemon:ping", { socket, req });
//
// A missing consumer THROWS (ResolutionError) — the declarative
// surface never silently no-ops.

import { ResolutionError } from "../soft.js";

export type Handler<C = any, R = any> = (ctx: C) => Promise<R>;

const registry = new Map<string, Handler>();

/** Register the consumer for a "namespace:action" name. */
export function consumer<C = any, R = any>(name: string, fn: Handler<C, R>): void {
    if (registry.has(name)) {
        throw new Error(`handler: duplicate consumer '${name}'`);
    }
    registry.set(name, fn as Handler);
}

/** Re-register (the debug/repl path only — the startup registration
 *  uses consumer(), which refuses duplicates). */
export function replaceConsumer<C = any, R = any>(name: string, fn: Handler<C, R>): void {
    registry.set(name, fn as Handler);
}

/** Dispatch: run the named consumer; a missing name THROWS. */
export async function dispatch<C = any, R = any>(name: string, ctx: C): Promise<R> {
    const h = registry.get(name);
    if (!h) throw new ResolutionError(`no consumer registered for '${name}'`);
    return h(ctx);
}

export function hasConsumer(name: string): boolean {
    return registry.has(name);
}

export function registeredNames(): string[] {
    return [...registry.keys()].sort();
}
