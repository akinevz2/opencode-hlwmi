// src/lib/resources/ensure.ts — the DEPENDENCY-ASSERTION layer.
//
// The resource-allocation principle: accessing a resource asserts its
// dependencies as CAUSAL OUTCOMES — the accessor's call CAUSES the
// dependency to come into existence; nothing "falls back to absent":
//
//   ensureDaemon()  — live? return it. dead socket? LAUNCH the daemon
//                     (--adopt: it supervises the existing lock state,
//                     never double-suspends). Unlaunchable? THROW.
//   requireDaemon() — the same, but the THROW is the contract (used
//                     where absence is a bug, not a state).
//
// Dependency rules encoded here:
//   observer access  → requires the daemon (launched on demand)
//   lift/decrement   → requires the daemon ONLY when the lock is held
//   daemon startup   → asserts herbstclient + herbstutil resolvable
//                      (the daemon dies loudly otherwise)
//   every launch     → awaited to its readiness hook + build-freshness
//                      assertion (BUILD MISMATCH throws)

import { readMeta, metaAlive } from "../daemon/client.js";
import type { DaemonMeta } from "../daemon/protocol.js";
import { spawnDaemonDetached } from "../self.js";
import { daemonFreshnessWarning, BUILD } from "../build-meta.js";
import { getHookStream } from "./hooks.js";
import { soft } from "../soft.js";
import { readState } from "../lock.js";
import { resolveUtility } from "../wm.js";
import { ResolutionError } from "../soft.js";

export interface EnsureDaemonOptions {
    /** the operator for the launch (default $USER) */
    operator?: string;
    /** the readiness deadline (default 15000) */
    timeoutMs?: number;
    /** never launch — assert liveness only (default false) */
    noLaunch?: boolean;
    /** FRESH launch: the daemon runs the FULL suspension startup
     *  (interrupt + notify) — the suspend path. Default: --adopt
     *  (supervise the existing state, never double-suspend). */
    fresh?: boolean;
}

/** The causal acquisition: live → return; dead → launch --adopt and
 *  await the readiness hook; unlaunchable → THROW (never a silent
 *  null). */
export async function ensureDaemon(opts: EnsureDaemonOptions = {}): Promise<DaemonMeta> {
    const existing = await readMeta();
    if (existing && (await metaAlive(existing))) {
        const stale = daemonFreshnessWarning(existing);
        if (stale) {
            // the STALE-DAEMON REPLACEMENT (the causal completion): a
            // daemon from an older build must never block — it is
            // terminated (its orphans die with it; the new holder
            // adopts via --adopt) and the launch proceeds
            console.error(`ensureDaemon: replacing a stale daemon (${stale})`);
            try {
                process.kill(existing.pid, "TERM");
            } catch (e) {
                soft(`the stale daemon pid ${existing.pid} kill`, e);
            }
            await Bun.sleep(400);
        } else {
            return existing;
        }
    }
    if (opts.noLaunch) {
        throw new ResolutionError("the daemon is not alive (noLaunch assertion)");
    }

    // CAUSAL LAUNCH: --adopt (supervise the existing state) or FRESH
    // (the full suspension startup — the suspend path)
    const operator = opts.operator ?? process.env.USER ?? "unknown";
    if (!spawnDaemonDetached(operator, opts.fresh === true)) {
        throw new ResolutionError("the daemon spawn failed");
    }
    const ready = await getHookStream().once("hlwmi_daemon_ready", opts.timeoutMs ?? 15000);
    if (!ready) {
        throw new ResolutionError("the daemon did not announce readiness in time");
    }
    const meta = await readMeta();
    if (!meta) throw new ResolutionError("the daemon readiness was announced but the meta is unreadable");
    const stale = daemonFreshnessWarning(meta);
    if (stale) throw new ResolutionError(stale);
    return meta;
}

/** The lifting/decrement acquisitions: the daemon is required ONLY
 *  when the lock is held; unlocked → null (a legitimate no-op state,
 *  not an error). */
export async function ensureDaemonForLift(): Promise<DaemonMeta | null> {
    const state = await readState();
    if (!state.locked) return null;
    return ensureDaemon();
}

/** The daemon's OWN dependency assertion (runs at startup): the
 *  binaries it needs must resolve, or the daemon dies LOUDLY (the
 *  caller's handshake fails with the cause) — never a half-alive
 *  supervisor. */
export function assertDaemonDependencies(): { herbstclient: string; herbstutil: string } {
    const hcBin = resolveUtility("herbstclient");
    if (!hcBin) throw new ResolutionError("herbstclient is unresolvable — the daemon cannot talk to the WM");
    const huBin = resolveUtility("herbstutil");
    if (!huBin) throw new ResolutionError("herbstutil is unresolvable — the daemon cannot read the monitor geometry");
    return { herbstclient: hcBin, herbstutil: huBin };
}

/** The build identity for the causal logs. */
export function dependencyLabel(): string {
    return `dependencies@${BUILD.sha}`;
}
