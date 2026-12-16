// src/lib/self.ts — how hlwmi re-invokes ITSELF detached (the
// notification loops, review hand-off). A standalone bunli binary is
// process.execPath; `bun run src/index.ts` needs argv[1].

import { recordCall } from "./trace.js";

export function selfCommand(extraArgs: string[]): { file: string; args: string[] } {
    const isStandalone = process.argv[0] === process.execPath;
    if (isStandalone) {
        return { file: process.execPath, args: extraArgs };
    }
    // dev: bun run <script>
    const script = process.argv[1];
    if (script) {
        return { file: process.execPath, args: [script, ...extraArgs] };
    }
    return { file: "hlwm", args: extraArgs };
}

/** Spawn `hlwm ...` detached (fire and forget, never wedges the caller). */
export function spawnSelfDetached(extraArgs: string[]): boolean {
    const { file, args } = selfCommand(extraArgs);
    recordCall(file, args);
    try {
        const proc = Bun.spawn([file, ...args], {
            stdout: "ignore",
            stderr: "ignore",
            stdin: "ignore",
        });
        if (proc.pid <= 0) return false;
        proc.unref?.();
        return true;
    } catch {
        return false;
    }
}
