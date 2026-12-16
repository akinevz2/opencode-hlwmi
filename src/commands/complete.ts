// src/commands/complete.ts — the enrolled completion surface (§1):
// the exhaustive compile-time-witnessed completions, printed for BOTH
// agent discovery and bash wiring.
//
//   hlwm complete [prefix]         everything matching <prefix>
//   hlwm complete --util <name>    one utility's surface
//   hlwm complete --raw            the raw enrolled JSON

import { defineCommand, option } from "@bunli/core";
import { z } from "zod";

import { ENROLLED, type EnrolledCompletion } from "../completions/generated.js";

export default defineCommand({
    name: "complete" as never,
    description: "print the enrolled (compile-time witnessed) completion surface",
    options: {
        util: option(z.string().optional(), {
            description: "restrict to one enrolled utility",
            short: "u",
        }),
        raw: option(z.boolean().default(false), {
            description: "print the enrolled JSON instead of the flattened surface",
            short: "r",
            argumentKind: "flag",
        }),
    },
    handler: async ({ flags, positional }) => {
        if (flags.raw) {
            console.log(JSON.stringify(ENROLLED, null, 2));
            return;
        }
        const prefix = (positional[0] ?? "").toLowerCase();
        const surface = flatten(ENROLLED).filter((c) =>
            prefix ? c.toLowerCase().startsWith(prefix) : true,
        );
        for (const c of surface) console.log(c);
    },
});

function flatten(enrolled: EnrolledCompletion[]): string[] {
    const out = new Set<string>();
    for (const u of enrolled) {
        for (const item of [...u.subcommands, ...u.flags, ...u.others]) {
            out.add(item);
        }
        // attribute paths where the witness carried them (attr paths
        // for the attr tree — herbstutil's surface)
        for (const attr of u.attributes ?? []) out.add(attr);
    }
    return [...out].sort();
}
