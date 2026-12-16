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
import { hc, hcRaw, ensureLockAttr, listClients, resolveUtility } from "./wm.js";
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
    const standaloneLive = standalone && opts.live && !opts.watch;
    const standaloneWatch = standalone && !!opts.watch;

    // STANDALONE WATCH: the SYSTEM watch binary owns the periodical
    // timer (our source carries no loop). STANDALONE LIVE: the hook
    // stream is the repaint source — blocking reads, EOF terminates.
    // DAEMON MODE: the control channel is STDIN (refresh | move
    // <geometry> | exit | EOF) — every repaint is event-caused.
    if (standaloneWatch) {
        return `#!/usr/bin/env bash
# hlwm observer wrapper — GENERATED (lib/observer.ts): standalone watch
# (the system watch binary owns the periodical timer).
exec watch -c -n ${opts.watch} ${JSON.stringify(opts.command)}
`;
    }

    return `#!/usr/bin/env bash
# hlwm observer wrapper — GENERATED (lib/observer.ts).${standalone ? " STANDALONE LIVE: the hook stream drives the repaint (blocking reads; EOF terminates)." : " The control channel is STDIN: refresh | move <WxH+X+Y> | exit | EOF(=exit)."}
set -uo pipefail
cmd=${JSON.stringify(opts.command)}
klass=${JSON.stringify(opts.klass ?? OBSERVER_CLASS)}

repaint() { clear; eval "$cmd"; }
report_growth() {
  out=$(eval "$cmd" 2>/dev/null)
  nc=$(printf '%s\n' "$out" | while IFS= read -r l; do printf '%s\n' "\${#l}"; done | sort -n | tail -1)
  nr=$(printf '%s\n' "$out" | grep -c '')
  herbstclient emit_hook hlwmi_observer_grew "$klass" "$nc" "$nr" 2>/dev/null
}

repaint
report_growth
${standalone ? `
# the repaint source: the hook stream (blocking reads; EOF terminates)
herbstclient --wait 2>/dev/null | grep --line-buffered -E '^hlwmi_|^focus_changed' | while IFS= read -r _; do
  repaint
  report_growth
done
` : `
# the control channel: park on read until a message or EOF
while IFS= read -r msg; do
  case "$msg" in
    refresh) repaint; report_growth ;;
    move\ *) herbstclient set_attr clients.$OWN_WIN.floating_geometry "\${msg#move }" 2>/dev/null ;;
    exit) break ;;
  esac
done
herbstclient emit_hook hlwmi_observer_gone "$klass" 2>/dev/null
exit 0
`}
`;
}

/** The managed handle: the daemon owns these; the stdio write end is
 *  the control channel (close it = dismiss). */
/** The geometry: bottom-right of the focused monitor's usable area —
 *  the herbstutil JSON shape (attributes.geometry as numbers).
 *  EXCEPTION-FIRST: unresolvable/missing geometry throws. */
export function geometryFromMonitor(
    attrs: any,
    cols: number,
    rows: number,
): { w: number; h: number; x: number; y: number } {
    const geo = attrs?.geometry;
    if (!geo || typeof geo.width !== "number" || typeof geo.height !== "number") {
        throw new Error(`monitor geometry shape (got '${JSON.stringify(geo)?.slice(0, 80)}')`);
    }
    const padDown = typeof attrs.pad_down === "number" ? attrs.pad_down : 33;
    const padUp = typeof attrs.pad_up === "number" ? attrs.pad_up : 0;
    const width = geo.width, height = geo.height;
    const cellW = 9, cellH = 18;
    const w = Math.min(width - 40, cols * cellW + 16);
    const h = Math.min(height - padDown - padUp - 20, rows * cellH + 16);
    return { w, h, x: width - w - 10, y: height - h - padDown };
}

export class ManagedTerminal {
    readonly proc: any;
    readonly opts: ObserverOptions;
    winid: string | null = null;
    cols: number;
    rows: number;
    private _closed = false;
    readonly closed: Promise<void>;
    /** resolves when the rule hook lands the winid (or null on timeout) */
    readonly winidReady: Promise<string | null>;

    constructor(proc: any, opts: ObserverOptions, cols: number, rows: number, closed: Promise<void>) {
        this.proc = proc;
        this.opts = opts;
        this.cols = cols;
        this.rows = rows;
        this.closed = closed;
        this.winidReady = new Promise<string | null>((r) => { this._winidResolve = r; });
    }
    private _winidResolve!: (v: string | null) => void;

    get open(): boolean {
        return !this._closed;
    }

    /** the winid landing (the rule hook's event — the spawn context
     *  adopts it on the handle's behalf) */
    adoptWinid(winid: string): void {
        this.winid = winid;
        this._winidResolve(winid);
    }

    adoptWinidFailed(): void {
        this._winidResolve(null);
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
     *  lands the winid) — the writes VERIFIED (the placement is the
     *  contract; a failed geometry write is a wrong-positioned
     *  terminal posing as placed) */
    async place(monitorAttrs: any): Promise<void> {
        if (!this.winid) throw new Error("place before the window id is known");
        const { w, h, x, y } = geometryFromMonitor(monitorAttrs, this.cols, this.rows);
        if (!this.opts.tiling) {
            const floated = await hc("set_attr", `clients.${this.winid}.floating`, "true");
            if (!floated?.ok) throw new Error(`the floating flag write failed for ${this.winid}`);
            const placed = await hc("set_attr", `clients.${this.winid}.floating_geometry`, `${w}x${h}+${x}+${y}`);
            if (!placed?.ok) throw new Error(`the geometry write failed for ${this.winid}: ${placed?.stderr?.trim() ?? "unreachable"}`);
        }
        if (this.opts.distracting) {
            const jumped = await hc("jumpto", this.winid);
            if (!jumped?.ok) throw new Error(`the focus grab failed for ${this.winid}`);
        }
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
        const closed = await hc("close", win.winid);
        if (!closed?.ok) throw new Error(`the observer close failed for ${win.winid}`);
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
    const locked = await hc("lock");
    if (!locked?.ok) throw new Error("the WM lock failed — the observer spawn cannot be focus-safe");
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
        // THE WINID: hlwm SUPPRESSES hooks while locked (no replay) —
        // and the window maps inside our lock window, so the rule hook
        // is lost. Resolve by ONE single-shot scan after the unlock;
        // the hook stream is the fallback for a late-mapping window
        // (deterministic: one scan, then one event wait — no polling).
        const resolveWinid = async (): Promise<void> => {
            await Bun.sleep(150);
            let win = (await listClients()).find((c) => c.klass === klass) ?? null;
            if (!win) {
                const e = await getHookStream().once("rule", 15000);
                if (e && e.args[0]?.startsWith("hlwmi_observer_spawned")) {
                    win = { winid: e.args[1] } as any;
                }
            }
            if (win) {
                termHandle.adoptWinid(win.winid);
                onWinid(win.winid);
            } else {
                termHandle.adoptWinidFailed();
            }
        };
        void resolveWinid();
        return termHandle;
    } finally {
        const unlocked = await hc("unlock");
        if (!unlocked?.ok) soft("the WM unlock after the observer spawn", unlocked?.stderr ?? "unreachable");
    }
}

/** The focused monitor's attr payload (the herbstutil JSON; the
 *  shared read for the daemon's placement AND the standalone CLI).
 *  EXCEPTION-FIRST: unresolvable/missing geometry throws. */
export async function readMonitorAttrs(): Promise<any> {
    const herbstutil = resolveUtility("herbstutil");
    if (!herbstutil) throw new Error("the herbstutil binary is unresolvable (the monitor geometry)");
    const mon = await hcRaw(herbstutil, ["attr", "monitors.focus."]);
    if (!mon?.ok) throw new Error("the monitor geometry read failed");
    try {
        return JSON.parse(mon.stdout)?.attributes;
    } catch (e) {
        throw new Error(`the monitor geometry parse failed: ${e instanceof Error ? e.message : e}`);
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
