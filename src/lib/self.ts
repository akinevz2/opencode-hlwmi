// src/lib/self.ts — how hlwmi re-invokes ITSELF detached (the
// notification loops, review hand-off). A standalone bunli binary is
// process.execPath; `bun run src/index.ts` needs argv[1].

import { recordCall } from "./trace.js";
import { hc } from "./wm.js";
import { dirname } from "node:path";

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

/** Spawn the daemon binary detached — VIA HERBSTCLIENT SPAWN (the
 *  house detachment machinery: the child survives anything, inherits
 *  the WM's env (DISPLAY etc. — the daemon spawns herbstclient and
 *  dunstify itself), and reparents away cleanly; its output lands in
 *  the herbst.service journal next to every other keybind child).
 *  The daemon is a SEPARATE artifact (dist/hlwm-daemon, stowed next
 *  to hlwm) — never a verb on the gateway's surface. adopt=true →
 *  the daemon supervises the existing state (no fresh suspension). */
export async function spawnDaemonDetached(operator: string, adopt = false): Promise<boolean> {
    const standalone =
        process.argv[0] === process.execPath
            ? dirname(process.execPath) + "/hlwm-daemon"
            : null;
    let daemonBin = process.env.HLWMI_DAEMON_BIN ?? standalone;
    if (!daemonBin) {
        // dev: resolve the stowed artifact first, else the dev entry
        const which = Bun.spawnSync(["bash", "-c", "command -v hlwm-daemon 2>/dev/null"], {
            stdout: "pipe", stderr: "ignore", stdin: "ignore",
        });
        const found = which.stdout.toString().trim();
        daemonBin = found || `${dirname(process.execPath)}/../src/daemon-main.ts`;
    }
    const args = daemonBin.includes("/")
        ? ["run", operator, ...(adopt ? ["--adopt"] : [])]
        : [];
    recordCall(daemonBin, args);
    if (args.length === 0) {
        // dev entry: bun <script> — via bash with the redirection
        const r = await hc("spawn", "bash", "-c",
            `exec ${process.execPath} ${daemonBin} run ${operator}${adopt ? " --adopt" : ""}`);
        return !!r?.ok;
    }
    // herbstclient spawn <bin> run <operator> [--adopt] — the WM owns the child
    const r = await hc("spawn", daemonBin, ...args);
    return !!r?.ok;
}
