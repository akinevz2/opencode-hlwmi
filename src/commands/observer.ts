// src/commands/observer.ts — the purpose-oriented terminal verb
// (the Mod-u toggle's unlocked half).
//
//   hlwm observer --toggle --command "hlwm status" --live
//
// The toggle: an observer window already open → close it; none →
// spawn one (floating bottom-right, sized to the command's output
// bounds, live-repainting). The managed object lives in
// lib/observer.ts; the toggle's liveness check is the pid file (the
// dclock convention — a window id may be recycled, a pid file may
// not) + the window's presence.

import { defineCommand, option } from "@bunli/core";
import { z } from "zod";
import { ManagedTerminal, OBSERVER_CLASS } from "../lib/observer.js";
import { runtimeFile, readText, writeText } from "../lib/runtime.js";
import { findOwnWindow } from "../lib/observer.js";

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
        }),
        live: option(z.boolean().default(false), {
            description: "repaint as the previous run completes",
            short: "l",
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
        }),
    },
    handler: async ({ flags }) => {
        const pidFile = runtimeFile(`observer.${OBSERVER_CLASS}.pid`);

        // the toggle: open → close
        if (flags.toggle) {
            const pidText = await readText(`observer.${OBSERVER_CLASS}.pid`);
            const win = await findOwnWindow(OBSERVER_CLASS);
            if (win || (pidText && await processAlive(Number(pidText)))) {
                if (win) {
                    const term = Object.create(ManagedTerminal.prototype) as ManagedTerminal;
                    await (term as any).constructor; // noop typing aid
                    const close = (ManagedTerminal.prototype as any).close;
                    await close.call({ opts: { klass: OBSERVER_CLASS, tiling: false, command: "" }, _closed: false }, );
                }
                if (pidText) await Bun.$`rm -f ${pidFile}`.quiet();
                console.log("observer: closed");
                return;
            }
        }

        // spawn (register the pid via a placeholder — the wrapper's own
        // pgid is what identifies the window; the pid file records the
        // spawn generation)
        const term = await ManagedTerminal.spawn({
            command: flags.command,
            distracting: flags.distracting,
            tiling: flags.tiling,
            live: flags.live,
            watch: flags.watch,
        });
        await writeText(`observer.${OBSERVER_CLASS}.pid`, String(term.pid || process.pid));
        console.log(`observer: spawned (${flags.command}${flags.live ? ", live" : ""}${flags.watch ? `, watch ${flags.watch}s` : ""}${flags.distracting ? ", distracting" : ""}${flags.tiling ? ", tiling" : ", floating bottom-right"})`);
    },
});

async function processAlive(pid: number): Promise<boolean> {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}
