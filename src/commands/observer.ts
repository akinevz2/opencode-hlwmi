// src/commands/observer.ts — the purpose-oriented terminal verb
// (the Mod-u toggle's unlocked half).
//
//   hlwm observer --toggle --command "hlwm status" --live
//
// The toggle: an observer window already open → close it; none →
// spawn one (floating bottom-right, sized to the command's output
// bounds, live-repainting). The managed object lives in
// lib/observer.ts; the toggle's liveness check is the window's
// presence (class-matched — a window id may be recycled, a class
// match may not lie).

import { defineCommand, option } from "@bunli/core";
import { z } from "zod";
import { spawnObserver, ManagedTerminal, OBSERVER_CLASS, readMonitorAttrs } from "../lib/observer.js";
import { authedCall } from "../lib/daemon/client.js";
import { ensureDaemon } from "../lib/resources/ensure.js";

export default defineCommand({
    name: "observer" as never,
    description: "spawn/toggle the purpose-oriented status terminal (the Mod-u observer)",
    options: {
        command: option(z.string().default("hlwm status"), {
            description: "the command whose output the terminal displays",
            short: "c",
        }),
        toggle: option(z.boolean().default(false), {
            description: "close the open observer instead of spawning",
            short: "t",
            argumentKind: "flag",
        }),
        live: option(z.boolean().default(false), {
            description: "repaint as the previous run completes",
            short: "l",
            argumentKind: "flag",
        }),
        watch: option(z.number().optional(), {
            description: "repaint every N seconds (watch mode)",
            short: "w",
        }),
        distracting: option(z.boolean().default(false), {
            description: "grab focus on show; hide on focus loss",
            short: "d",
        }),
        tiling: option(z.boolean().default(false), {
            description: "spawn in the current tiling frame instead of floating bottom-right",
            argumentKind: "flag",
        }),
    },
    handler: async ({ flags }) => {
        // the CAUSAL acquisition: the observer handle is DAEMON-OWNED
        // (the stdio pipes live as long as the daemon) — the daemon is
        // ensured (LAUNCHED --adopt when the socket is dead), and the
        // toggle rides the socket. Only an unlaunchable daemon falls
        // to the standalone spawn.
        try {
            const meta = await ensureDaemon();
            const res = await authedCall({
                op: "observer-toggle",
                title: flags.command,
                who: "cli",
            });
            if (res?.ok) {
                console.log(`observer: toggled via the daemon (${flags.command})`);
                return;
            }
            console.error("observer: the daemon toggle was not accepted — falling back to the standalone spawn");
        } catch (e) {
            console.error(`observer: the daemon is unlaunchable (${e instanceof Error ? e.message : String(e)}) — standalone`);
        }

        // the standalone fallback (no daemon): spawn directly — the
        // wrapper is repaint-only (no stdin control); dismissal is
        // the class-scan close
        if (flags.toggle) {
            const closed = await ManagedTerminal.closeByClass(OBSERVER_CLASS);
            if (closed) {
                console.log("observer: closed");
                return;
            }
            const { listClients } = await import("../lib/wm.js");
            const seen = (await listClients()).map((c) => JSON.stringify(c.klass)).join(", ");
            console.log(`observer: none open — spawning (class scan: ${seen})`);
        }

        const term = await spawnObserver({
            command: flags.command,
            distracting: flags.distracting,
            tiling: flags.tiling,
            live: flags.live,
            watch: flags.watch,
        }, null, () => {}, true);
        // the standalone placement: await the rule hook's winid, then
        // place bottom-right (the CLI lives long enough for that)
        const winid = await Promise.race([term.winidReady, Bun.sleep(12000).then(() => null)]);
        if (winid) {
            await term.place(await readMonitorAttrs());
            console.log(`observer: placed bottom-right (${winid})`);
        }
        console.log(
            `observer: spawned standalone (${flags.command}${flags.live ? ", live" : ""}` +
                `${flags.watch ? `, watch ${flags.watch}s` : ""}` +
                `${flags.distracting ? ", distracting" : ""}` +
                `${flags.tiling ? ", tiling" : ", floating"})`,
        );
        void term;
    },
});
