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

/** Spawn the daemon binary detached (suspend's implicit spawn). The
 *  daemon is a SEPARATE artifact (dist/hlwm-daemon, stowed next to
 *  hlwm) — never a verb on the gateway's surface. Resolution:
 *  HLWMI_DAEMON_BIN override → dirname(execPath)/hlwm-daemon (the
 *  standalone layout: both artifacts stow side by side) → the dev
 *  entry via bun. Plain Bun.spawn (stdio → /dev/null, unref) — the
 *  standalone artifact survives its parent's exit. */
export function spawnDaemonDetached(operator: string): boolean {
    const standalone =
        process.argv[0] === process.execPath
            ? require("node:path").dirname(process.execPath) + "/hlwm-daemon"
            : null;
    const daemonBin = process.env.HLWMI_DAEMON_BIN ?? standalone;
    let cmd: string[];
    if (daemonBin) {
        cmd = [daemonBin, "run", operator];
    } else {
        // dev: the entry runs under bun
        const script = new URL("../src/daemon-main.ts", import.meta.url).pathname;
        cmd = [process.execPath, script, "run", operator];
    }
    recordCall(cmd[0], cmd.slice(1));
    try {
        const proc = Bun.spawn(cmd, {
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
        });
        if (proc.pid <= 0) return false;
        proc.unref?.();
        return true;
    } catch {
        return false;
    }
}
