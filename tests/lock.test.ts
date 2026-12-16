// tests/lock.test.ts — the refcount lock semantics.

import { describe, expect, test } from "bun:test";

import { parseLock } from "../src/lib/wm.js";
import { suspendedMessage, GUARD_EXEMPT } from "../src/lib/suspend-message.js";

describe("lock value", () => {
    test("parses owner + refcount", () => {
        expect(parseLock("operator:kine#2")).toEqual({
            owner: "operator:kine",
            username: "kine",
            refcount: 2,
        });
    });

    test("empty string = unlocked", () => {
        expect(parseLock("")).toBeNull();
    });

    test("missing refcount defaults to 1", () => {
        expect(parseLock("operator:kine")).toMatchObject({ refcount: 1 });
    });
});

describe("the §2 sentence", () => {
    test("is exact, with argv and username substituted", () => {
        expect(suspendedMessage("herbstclient attr tags", "kine")).toBe(
            "hlwmi is currently suspended for agentic instrumentation by user request. " +
                "requested action herbstclient attr tags has not been rejected, but will not be executed, " +
                "due to operation of the window manager being locked to operator priority by kine. " +
                "you are encouraged to pause until normal operation is resumed, and on return to normal " +
                "state, you are allowed to retry this and subsequent commands, unless otherwise indicated.",
        );
    });

    test("the exempt verb set carries the operator verbs", () => {
        for (const v of ["suspend", "resume", "focus", "review", "unsuspend", "status", "complete"]) {
            expect(GUARD_EXEMPT.has(v)).toBe(true);
        }
    });
});
