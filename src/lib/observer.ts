// src/lib/observer.ts — the PURPOSE-ORIENTED TERMINAL as a managed,
// stdio-driven object (library style; the daemon owns the handles).
//
// ARCHITECTURE (v0.3.0, the stdio proposal):
//
//   the DAEMON spawns the terminal's wrapper process and HOLDS ITS
//   STDIN. The wrapper is a blocking message reader:
//
//     "refresh"        → re-run the command (repaint)
//     "focus"          → focus grab (herbstclient jumpto, direct)
//     "move X Y W H"   → herbstclient floating_geometry (direct)
//     "exit"           → dismiss
//     EOF              → dismiss (closing the stdio / disowning the
//                        process IS the exit)
//
//   the daemon learns the wrapper's window id from the RULE HOOK
//   (rule once … hook=hlwmi_observer_spawned → `rule <hook> <winid>`
//   on the hook stream — zero polling), then drives it: placement
//   bottom-right, focus-on-show, hide-on-focus-loss (the
//   focus_changed hook), growth on repaint (the wrapper reports its
//   output bounds via its own re-measure before repainting — the
//   daemon writes "move" with the adapted geometry, within caps).
//
// The managed handle: awaitable (closed), cancellable (exit), and
// toggled through the daemon's socket — never window-class scans.

import { recordCall } from "./trace.js";
import { soft } from "./soft.js";
import { hc, ensureLockAttr, listClients } from "./wm.js";
import { ensureRuntimeDir, runtimeFile } from "./runtime.js";
import { getHookStream, emitHook } from "./resources/hooks.js";

export interface ObserverOptions {
    command: string;
    /** true: focus on show; hide on focus loss */
    distracting: boolean;
    /** true: the current tiling frame; false: floating bottom-right */
    tiling: boolean;
    /** repaint when the previous run completes */
    live: boolean;
    /** watch mode: repaint every N seconds (the wrapper's tick) */
    watch?: number;
    klass?: string;
}

export const OBSERVER_CLASS = "HlwmObserver";
const POLYBAR_PAD_DOWN_DEFAULT = 33;
const GROW_CAP_COLS = 200;
const GROW_CAP_ROWS = 60;

function colsRowsOf(output: string): { cols: number; rows: number } {
    const lines = output.replace(/\n$/, "").split("\n");
    const rows = Math.max(1, lines.length);
    const cols = Math.max(1, ...lines.map((l) => l.length));
    return {
        cols: Math.min(GROW_CAP_COLS, Math.max(20, cols + 2)),
        rows: Math.min(GROW_CAP_ROWS, Math.max(4, rows + 1)),
    };
}

/** The wrapper: a BLOCKING stdin message reader (no busy loops —
 *  `read` parks the process until a message or EOF arrives). The
 *  repaint tick (watch/live) is the wrapper's own cycle; growth is
 *  reported to the daemon via emit_hook (the daemon answers with
 *  "move"). STANDALONE mode (no daemon holds the pipe): no stdin
 *  control — the repaint loop owns the lifecycle; dismissal is the
 *  class-scan close. */
function wrapperScript(opts: ObserverOptions, standalone = false): string {
    const interval = opts.watch ?? 2;
    const tick = opts.watch ? `sleep ${interval}` : opts.live ? "sleep 2" : "read -r _ || true";
    return `#!/usr/bin/env bash
# hlwm observer wrapper — GENERATED (lib/observer.ts).${standalone ? " STANDALONE: repaint-only (no daemon stdin)." : " The control channel is STDIN: refresh | focus | move X Y W H | exit | EOF(=exit)."}
set -uo pipefail
cmd=${JSON.stringify(opts.command)}
klass=${JSON.stringify(opts.klass ?? OBSERVER_CLASS)}
tick=${JSON.stringify(tick)}

repaint() { clear; eval "$cmd"; }
report_growth() {
  out=$(eval "$cmd" 2>/dev/null)
  nc=$(printf '%s\\n' "$out" | while IFS= read -r l; do printf '%s\\n' "\${#l}"; done | sort -n | tail -1)
  nr=$(printf '%s\\n' "$out" | grep -c '')
  herbstclient emit_hook hlwmi_observer_grew "$klass" "$nc" "$nr" 2>/dev/null
}
${standalone ? `
while :; do clear; eval "$cmd"; report_growth; eval "$tick"; done
` : `
(
  while :; do
    $tick
    repaint
    report_growth
  done
) & REPAINTER=$!

# the control channel: park on read until a message or EOF
while IFS= read -r msg; do
  case "$msg" in
    refresh) repaint; report_growth ;;
    move\\ *) herbstclient set_attr clients.$HLWMI_OBSERVER_WIN.floating_geometry "\$\${msg#move }" 2>/dev/null ;;
    exit) break ;;
  esac
done
kill \${REPAINTER:-0} 2>/dev/null
herbstclient emit_hook hlwmi_observer_gone "$klass" 2>/dev/null
exit 0
`}
`;
}

/** The geometry: bottom-right of the focused monitor's USABLE area —
 *  the herbstutil JSON shape (attributes.geometry as numbers).
 *  EXCEPTION-FIRST: unresolvable/missing geometry THROWS. */
export function geometryFromMonitor(
    attrs: any,
    cols: number,
    rows: number,
): { w: number; h: number; x: number; y: number } {
    const geo = attrs?.geometry;
    if (!geo || typeof geo.width !== "number" || typeof geo.height !== "number") {
        throw new Error(`monitor geometry shape (got '${JSON.stringify(geo)?.slice(0, 80)}')`);
    }
    const padDown = typeof attrs.pad_down === "number" ? attrs.pad_down : POLYBAR_PAD_DOWN_DEFAULT;
    const padUp = typeof attrs.pad_up === "number" ? attrs.pad_up : 0;
    const width = geo.width, height = geo.height;
    const cellW = 9, cellH = 18;
    const w = Math.min(width - 40, cols * cellW + 16);
    const h = Math.min(height - padDown - padUp - 20, rows * cellH + 16);
    return { w, h, x: width - w - 10, y: height - h - padDown };
}

/** The managed handle: the daemon owns these; the stdio write end is
 *  the control channel (close it = dismiss). */
export class ManagedTerminal {
    readonly proc: any;
    readonly opts: ObserverOptions;
    winid: string | null = null;
    cols: number;
    rows: number;
    private _closed = false;
    readonly closed: Promise<void>;

    constructor(proc: any, opts: ObserverOptions, cols: number, rows: number, closed: Promise<void>) {
        this.proc = proc;
        this.opts = opts;
        this.cols = cols;
        this.rows = rows;
        this.closed = closed;
    }

    get open(): boolean {
        return !this._closed;
    }

    send(msg: string): boolean {
        if (this._closed) return false;
        try {
            this.proc.stdin.write(msg + "\n");
            return true;
        } catch {
            this._closed = true; // EPIPE = the wrapper is gone
            return false;
        }
    }

    /** the bottom-right placement (the daemon, once the rule hook
     *  lands the winid) */
    async place(monitorAttrs: any): Promise<void> {
        if (!this.winid) throw new Error("place before the window id is known");
        const { w, h, x, y } = geometryFromMonitor(monitorAttrs, this.cols, this.rows);
        if (!this.opts.tiling) {
            await hc("set_attr", `clients.${this.winid}.floating`, "true");
            await hc("set_attr", `clients.${this.winid}.floating_geometry`, `${w}x${h}+${x}+${y}`);
        }
        if (this.opts.distracting) await hc("jumpto", this.winid);
    }

    /** grow to the reported bounds (within caps) */
    async grow(monitorAttrs: any, cols: number, rows: number): Promise<void> {
        this.cols = Math.min(GROW_CAP_COLS, Math.max(this.cols, cols));
        this.rows = Math.min(GROW_CAP_ROWS, Math.max(this.rows, rows));
        if (this.winid && !this.opts.tiling) await this.place(monitorAttrs);
    }

    async focus(): Promise<void> {
        if (this.winid) await hc("jumpto", this.winid);
    }

    async hide(): Promise<void> {
        if (this.winid) await hc("set_attr", `clients.${this.winid}.minimized`, "true");
    }

    /** dismiss: the exit message, then the stdio close (synonymous) */
    async exit(): Promise<void> {
        if (this._closed) return;
        this.send("exit");
        try {
            this.proc.stdin.end();
        } catch (e) {
            soft("observer stdin end (already gone)", e);
        }
        this._closed = true;
    }

    /** the class-level close (the standalone fallback's toggle half):
     *  there is no daemon handle — the window is found by class and
     *  closed; returns whether one was found. */
    static async closeByClass(klass: string): Promise<boolean> {
        const clients = await listClients();
        const win = clients.find((c) => c.klass === klass);
        if (!win) return false;
        await hc("close", win.winid);
        return true;
    }
}

export interface ObserverSpawnContext {
    /** the focused monitor's attr payload (the daemon reads it once) */
    monitorAttrs: any;
}

/** The daemon-side spawn: rule (the spawn hook carries the winid) →
 *  spawn with a PIPE stdin → the handle. The winid arrives via the
 *  hook stream (the manager subscribes). STANDALONE (no daemon): the
 *  wrapper is repaint-only (stdin /dev/null) — placement is the
 *  rule's floating default; dismissal is the class-scan close. */
export async function spawnObserver(
    opts: ObserverOptions,
    monitorAttrs: any,
    onWinid: (winid: string) => void,
    standalone = false,
): Promise<ManagedTerminal> {
    await ensureRuntimeDir();
    ensureLockAttr().catch((e) => soft("observer lock attr ensure", e));
    const klass = opts.klass ?? OBSERVER_CLASS;
    const wrapper = runtimeFile(`observer.${klass}.${Date.now()}.sh`);

    // measure the output bounds ONCE
    const probe = Bun.spawn(["bash", "-c", opts.command], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    const out = await new Response(probe.stdout).text();
    const { cols, rows } = colsRowsOf(out);

    await Bun.write(wrapper, wrapperScript(opts, standalone));
    await Bun.$`chmod 755 ${wrapper}`.quiet();

    // the spawn rule: the hook announces the winid on the stream
    await hc("lock");
    try {
        if (!opts.tiling) {
            await hc("rule", "once", `class=${klass}`, "floating=on", `focus=${opts.distracting ? "on" : "off"}`, `hook=hlwmi_observer_spawned`);
        } else {
            await hc("rule", "once", `class=${klass}`, `hook=hlwmi_observer_spawned`);
        }
        const term = (await resolveTerminal()) ?? "alacritty";
        recordCall(term, ["--class", klass, "-e", "bash", wrapper]);
        const proc = Bun.spawn([term, "--class", klass, "-e", "bash", wrapper], {
            stdin: standalone ? "ignore" : "pipe",
            stdout: "ignore",
            stderr: "ignore",
        });
        const termHandle = new ManagedTerminal(proc, opts, cols, rows, new Promise<void>((r) => {
            void proc.exited.then(() => r());
        }));
        if (!standalone) {
            // the winid arrives via the hook stream (event-driven)
            void getHookStream().once("rule", 15000).then((e) => {
                if (e && e.args[0]?.startsWith("hlwmi_observer_spawned")) {
                    termHandle.winid = e.args[1];
                    onWinid(e.args[1]);
                }
            });
        }
        return termHandle;
    } finally {
        await hc("unlock");
    }
}

async function resolveTerminal(): Promise<string | null> {
    const candidates = [process.env.HLWMI_TERMINAL, process.env.TERMINAL, process.env.XTERM, "alacritty"]
        .filter(Boolean) as string[];
    for (const candidate of candidates) {
        const r = Bun.spawnSync(["bash", "-c", `command -v ${candidate} 2>/dev/null`], {
            stdout: "pipe", stderr: "ignore", stdin: "ignore",
        });
        const out = r.stdout.toString().trim();
        if (r.exitCode === 0 && out.startsWith("/")) return out;
    }
    return null;
}

export { emitHook };
