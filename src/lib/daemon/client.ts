// src/lib/daemon/client.ts — every hlwm command's door to the daemon.
//
// Fail-soft by contract: a missing socket, a dead daemon or a slow
// reply resolves null and the caller falls back to the direct WM
// path (the v0.1 semantics). The daemon is the arbiter while it
// lives; it is never a single point of failure.

import type { DaemonRequest, DaemonResponse, DaemonMeta } from "./protocol.js";
import { DAEMON_META, DAEMON_SOCKET } from "./protocol.js";
import { RUNTIME_DIR } from "../runtime.js";

const CONNECT_TIMEOUT_MS = 4000;
const CALL_TIMEOUT_MS = 8000;

export { DAEMON_META, DAEMON_SOCKET, RUNTIME_DIR };

/** The 0600 metadata sidecar (pid + delegation token), or null. */
export async function readMeta(): Promise<DaemonMeta | null> {
    try {
        const meta = JSON.parse(await Bun.file(DAEMON_META).text()) as DaemonMeta;
        if (typeof meta?.pid !== "number" || typeof meta?.token !== "string") return null;
        return meta;
    } catch {
        return null;
    }
}

export async function metaAlive(meta: DaemonMeta): Promise<boolean> {
    try {
        process.kill(meta.pid, 0);
        return true;
    } catch {
        return false;
    }
}

/** One JSON-line call to the daemon. Resolves null on ANY failure —
 *  the caller decides the fallback. */
export function daemonCall(req: DaemonRequest, timeoutMs = CALL_TIMEOUT_MS): Promise<DaemonResponse | null> {
    return new Promise((resolve) => {
        let done = false;
        const settle = (v: DaemonResponse | null) => {
            if (!done) {
                done = true;
                clearTimeout(timer);
                resolve(v);
            }
        };
        const timer = setTimeout(() => settle(null), timeoutMs);
        let buf = "";
        let conn: any = null;
        try {
            conn = Bun.connect({
                unix: DAEMON_SOCKET,
                socket: {
                    data(_s: any, d: Uint8Array) {
                        buf += new TextDecoder().decode(d);
                        const nl = buf.indexOf("\n");
                        if (nl !== -1) {
                            try {
                                settle(JSON.parse(buf.slice(0, nl)) as DaemonResponse);
                            } catch {
                                settle(null);
                            }
                        }
                    },
                    error() {
                        settle(null);
                    },
                    close() {
                        settle(null);
                    },
                },
            } as any).then((c: any) => {
                conn = c;
                c.write(JSON.stringify(req) + "\n");
            }).catch(() => {
                settle(null);
            });
        } catch {
            settle(null);
        }
    });
}

/** Is a daemon actually listening on the socket? (the stale probe) */
export function probeSocket(timeoutMs = CONNECT_TIMEOUT_MS): Promise<DaemonResponse | null> {
    return daemonCall({ op: "ping" }, timeoutMs);
}

/** Convenience: authenticated call using the sidecar token. */
export async function authedCall(req: DaemonRequest): Promise<DaemonResponse | null> {
    const meta = await readMeta();
    if (!meta || !(await metaAlive(meta))) return null;
    return daemonCall({ ...req, token: meta.token });
}
