// src/lib/notify-fallback.ts — the strays reaper (v0.2.1 fallback).
//
// The daemon reaps its OWN notification registry on lift; this reaps
// the pid-file strays a crashed daemon may have left behind (the
// fail-soft path resume/unsuspend take when the daemon is gone).

import { runtimeFile, readText } from "./runtime.js";
import { soft } from "./soft.js";

export async function killLoops(): Promise<void> {
    for (const file of await listPidFiles()) {
        if (file.pid > 0) {
            try {
                process.kill(file.pid, "TERM");
            } catch (e) { soft("already gone", e); }
        }
        try {
            Bun.spawnSync(["rm", "-f", file.name]);
        } catch (e) { soft("fail-soft", e); }
    }
}

async function listPidFiles(): Promise<Array<{ name: string; pid: number }>> {
    try {
        const proc = Bun.spawn(
            ["bash", "-c", `ls ${runtimeFile("notif.*.pid")} 2>/dev/null || true`],
            { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
        );
        const out = await new Response(proc.stdout).text();
        const names = out.split("\n").filter(Boolean);
        const res: Array<{ name: string; pid: number }> = [];
        for (const name of names) {
            try {
                const pid = Number((await Bun.file(name).text()).trim());
                if (Number.isFinite(pid) && pid > 0) res.push({ name, pid });
            } catch (e) { soft("fail-soft", e); }
        }
        return res;
    } catch {
        return [];
    }
}

export { readText };
