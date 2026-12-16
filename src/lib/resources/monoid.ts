// src/lib/resources/monoid.ts — the MESSAGE MONOID (library level).
//
// Each RESOURCE declares an OBJECT OF MESSAGES it can respond to;
// every message is a SEQUENCE OF OPERATIONS composed as a monoid:
//
//   identity : the empty sequence (the no-op op)
//   combine  : sequential composition — (a, b) ⇒ run a, feed its
//              context into b
//   fold     : ops.reduce(combine, identity)(ctx)
//
// The sequencing is DATA: a resource's message object is
// `Record<"ns:action", Op[]>`; bindMessages() registers each message
// as a consumer whose handler IS the fold. Procedural sequencing
// becomes declarative structure — the transition tables name
// messages; the messages name their op sequences.

import { consumer } from "./handlers.js";
import { ResolutionError } from "../soft.js";

/** One operation: takes the context, returns (a possibly-enriched)
 *  context. Never swallows errors — a failing op fails the fold. */
export type Op<C> = (ctx: C) => Promise<C> | C;

export interface Monoid<C> {
    readonly id: Op<C>;
    readonly combine: (a: Op<C>, b: Op<C>) => Op<C>;
}

/** The op monoid: identity = the empty op; combine = Kleisli-style
 *  sequential composition over the context. */
export function opMonoid<C>(): Monoid<C> {
    return {
        id: async (ctx) => ctx,
        combine: (a, b) => async (ctx) => b(await a(ctx)),
    };
}

/** The fold: left-to-right over the op sequence (associative — the
 *  grouping is irrelevant, the order is the contract). An empty
 *  sequence is the identity: the message legitimately no-ops. */
export function foldOps<C>(ops: Op<C>[]): Op<C> {
    const m = opMonoid<C>();
    return ops.reduce(m.combine, m.id);
}

/** A context-enriching op: attach a fact to the context (the ops
 *  communicate through the fold's context, not through closures). */
export function withFact<C extends Record<string, any>, K extends string, V>(
    key: K,
    get: (ctx: C) => V,
): Op<C> {
    return (ctx) => ({ ...ctx, [key]: get(ctx) });
}

/** A GUARD op: assert a predicate on the context or THROW (the
 *  exception-first policy — a failing guard fails the fold). */
export function guard<C>(what: string, predicate: (ctx: C) => boolean): Op<C> {
    return (ctx) => {
        if (!predicate(ctx)) {
            throw new ResolutionError(`the guard '${what}' failed`);
        }
        return ctx;
    };
}

/** The resource's message object: message name → the op sequence. */
export type MessageSpec<C> = Record<string, Op<C>[]>;

/** Bind a resource's messages: each "ns:action" becomes a consumer
 *  whose handler is the monoid fold over its op sequence. */
export function bindMessages<C>(resource: string, spec: MessageSpec<C>): void {
    for (const [name, ops] of Object.entries(spec)) {
        const fullName = name.includes(":") ? name : `${resource}:${name}`;
        consumer(fullName, (async (ctx: any) => (foldOps(ops) as any)(ctx)));
    }
}
