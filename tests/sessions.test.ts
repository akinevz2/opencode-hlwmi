// tests/sessions.test.ts — the §4 ordering rule.

import { describe, expect, test } from "bun:test";

import { orderSessions, sessionMeta, type OcSession } from "../src/lib/opencode-api.js";
import { ordered } from "../src/lib/probe.js";

const sessions: OcSession[] = [
    { id: "s_new", title: "new", time: { created: 200, updated: 1000 } },
    { id: "s_old_running", title: "old running", time: { created: 10, busy: 11, updated: 20 } },
    { id: "s_mid", title: "mid", time: { created: 100, updated: 300 } },
];

describe("session ordering", () => {
    test("oldest running first, most recently interacted with last", () => {
        const meta = sessionMeta(sessions, { s_old_running: { type: "running" } });
        const ids = orderSessions(meta).map((m) => m.id);
        expect(ids).toEqual(["s_old_running", "s_mid", "s_new"]);
    });

    test("probe.ordered agrees", () => {
        const meta = sessionMeta(sessions, { s_old_running: { type: "running" } });
        expect(ordered(meta).map((m) => m.id)).toEqual(["s_old_running", "s_mid", "s_new"]);
    });
});
