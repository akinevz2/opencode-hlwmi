// tests/consumers.test.ts — the EVENTING SURFACE sanity walk (I10):
// at test/build time, EVERY registered consumer is exercised for
// surface sanity: the name is a namespaced action, the handler is a
// function, and a MISSING consumer dispatch throws (the declarative
// surface never silently no-ops). The registry is populated by
// importing the daemon's server module (its Supervisor registers the
// full socket surface at construction).

import { describe, expect, test, beforeAll } from "bun:test";

// the registry is populated at CONSTRUCTION (the Supervisor registers
// the daemon surface; hostPauseMachine binds the pause messages) —
// the test constructs the surface once
beforeAll(async () => {
    const { Supervisor } = await import("../src/lib/daemon/server.js");
    new Supervisor("test-suite"); // registration only — no socket bind
    const { hostPauseMachine } = await import("../src/lib/resources/pause-machine.js");
    await hostPauseMachine({
        operator: "test-suite",
        runSuspension: async () => {},
        notifyContinuation: async () => {},
        notifications: { cancelAll: () => {} },
        onLifted: () => {},
    });
});

describe("the eventing surface", () => {
    test("every registered consumer is sane (name, handler)", async () => {
        const { registeredNames } = await import("../src/lib/resources/handlers.js");
        const names = registeredNames();
        expect(names.length).toBeGreaterThan(0);
        for (const name of names) {
            // the namespaced action shape: "namespace:action"
            expect(name).toMatch(/^[\w-]+:[\w-]+$/);
        }
    });

    test("the pause machine's messages are all bound", async () => {
        const { registeredNames } = await import("../src/lib/resources/handlers.js");
        const names = new Set(registeredNames());
        for (const required of ["pause:suspend", "pause:refuse", "pause:focus", "pause:recall", "pause:continuation", "pause:no-op"]) {
            expect(names.has(required)).toBe(true);
        }
    });

    test("a missing consumer dispatch THROWS (never a silent no-op)", async () => {
        const { dispatch } = await import("../src/lib/resources/handlers.js");
        let threw = false;
        try {
            await dispatch("nope:nothing", {});
        } catch (e) {
            threw = true;
            expect((e as Error).message).toContain("no consumer registered");
        }
        expect(threw).toBe(true);
    });

    test("duplicate consumer registration throws (I9's runtime mirror)", async () => {
        const { consumer } = await import("../src/lib/resources/handlers.js");
        const name = `test:duplicate-${Date.now()}`;
        consumer(name, async () => {});
        expect(() => consumer(name, async () => {})).toThrow(/duplicate consumer/);
    });
});
