// src/lib/observer.ts — the PURPOSE-ORIENTED TERMINAL as a managed,
// API-driven object (library style; the Mod-u toggle's engine).
//
// A ManagedTerminal is spawnable, awaitable, closable, hideable,
// showable and focusable:
//
//   const term = await ManagedTerminal.spawn({
//     command: "hlwm status",
//     distracting: false,   // true: grabs focus; hides on focus loss
//     tiling: false,        // true: opens in the current tiling frame
//     live: true,           // the output repaints as the command changes
//   });
//   await term.closed;      // resolves when the terminal is gone
//   await term.hide(); await term.show(); await term.focus();
//   await term.recompute(); // re-measure the output bounds, resize
//
// Geometry: bottom-right of the focused monitor's usable area (the
// dclock $Mod-z pattern — computed from herbstutil's monitor
// geometry, the polybar pad reserved), the SIZE adapting to the
// command's output bounds (measured by running the command once
// through a pipe; grown on later repaints within reason).
//
// The repaint contract (live): the command runs inside a generated
// wrapper script that clears + re-runs it on each tick (watch-style:
// on a fixed period; live-style: on the previous run's completion),
// and — floating only — re-measures its own output and resizes its
// own window via the hlwm floating_geometry attr (the wrapper's
// ancestry is NOT agentic: the terminal is a WM-spawned child, so
// the shim passes it straight to the real herbstclient).

import { recordCall } from "./trace.js";
import { ResolutionError } from "./soft.js";
import { hc, hcRaw, listClients } from "./wm.js";
import { ensureRuntimeDir, runtimeFile } from "./runtime.js";
import { resolveUtility } from "./wm.js";
import { soft } from "./soft.js";

export interface ObserverOptions {
    /** the command whose output the terminal displays */
    command: string;
    /** true: grab focus on show, hide on focus loss; false: never steals */
    distracting: boolean;
    /** true: spawn in the current tiling frame; false: floating
     *  bottom-right with adaptive geometry */
    tiling: boolean;
    /** repaint when the previous run completes (steady-state refresh) */
    live: boolean;
    /** watch mode: repaint on a periodical timer (seconds; default 2) */
    watch?: number;
    /** the class name for the WM rule + the toggle's identity */
    klass?: string;
}

export const OBSERVER_CLASS = "HlwmObserver";
const POLYBAR_PAD_DOWN = 33;
const GROW_CAP_COLS = 200; // the "within reason" bounds
const GROW_CAP_ROWS = 60;

function colsRowsOf(output: string): { cols: number; rows: number } {
    const lines = output.split("\n");
    const rows = Math.max(1, lines.filter((l, i) => i < lines.length - 1 || l !== "").length);
    const cols = Math.max(1, ...lines.map((l) => l.length));
    return {
        cols: Math.min(GROW_CAP_COLS, Math.max(20, cols + 2)),
        rows: Math.min(GROW_CAP_ROWS, Math.max(4, rows + 1)),
    };
}

/** Generate the repaint wrapper (the command runs INSIDE the
 *  terminal; floating mode grows the window to fit the output). */
function wrapperScript(opts: ObserverOptions, cols: number, rows: number): string {
    const interval = opts.watch ?? 2;
    const tick = opts.watch
        ? `sleep ${interval}`
        : opts.live ? "sleep 2" : 'read -r -p "" _ || true';
    return `#!/usr/bin/env bash
# hlwm observer wrapper — GENERATED (lib/observer.ts). No awk: the
# grow-to-fit uses cut/sort only.
set -uo pipefail
cols=${cols}; rows=${rows}
cmd=${JSON.stringify(opts.command)}
${opts.tiling ? `
while :; do clear; eval "$cmd"; ${tick}; done
` : `
own_win() {
  pgid=$(ps -o pgid= -p $$ | tr -d ' ')
  for w in $(herbstclient list_clients 2>/dev/null); do
    c=$(herbstclient attr clients.$w.pgid 2>/dev/null || echo 0)
    [ "$c" = "$pgid" ] && { echo "$w"; return; }
  done
}
grow() {
  w=$(own_win) || return 0
  [ -n "$w" ] || return 0
  out=$(eval "$cmd" 2>/dev/null)
  nc=$(printf '%s\\n' "$out" | while IFS= read -r l; do printf '%s\\n' "\${#l}"; done | sort -n | tail -1)
  nr=$(printf '%s\\n' "$out" | grep -c '')
  grew=0
  [ "\${nc:-0}" -gt "$cols" ] && [ "$nc" -lt ${GROW_CAP_COLS} ] && cols=$(( nc + 2 )) && grew=1
  [ "\${nr:-0}" -gt "$rows" ] && [ "$nr" -lt ${GROW_CAP_ROWS} ] && rows=$(( nr + 1 )) && grew=1
  [ "$grew" = "1" ] && herbstclient attr clients.$w.floating_geometry "$(( cols * 9 ))x$(( rows * 18 ))" 2>/dev/null
}
while :; do clear; eval "$cmd"; grow; ${tick}; done
`}
`;
}

export class ManagedTerminal {
    readonly pid: number;
    readonly opts: ObserverOptions;
    readonly wrapper: string;
    private _closed = false;
    readonly closed: Promise<void>;

    private constructor(pid: number, opts: ObserverOptions, wrapper: string, closedPromise: Promise<void>) {
        this.pid = pid;
        this.opts = opts;
        this.wrapper = wrapper;
        this.closed = closedPromise;
    }

    /** The managed spawn (the whole sequence: measure → rule → spawn
     *  → identify → place → focus/hide). */
    static async spawn(opts: ObserverOptions): Promise<ManagedTerminal> {
        await ensureRuntimeDir();
        const klass = opts.klass ?? OBSERVER_CLASS;
        const wrapper = runtimeFile(`observer.${klass}.${Date.now()}.sh`);

        // 1) measure the output bounds ONCE (through a pipe)
        const probe = Bun.spawn(["bash", "-c", opts.command], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
        const probeOut = await new Response(probe.stdout).text();
        const { cols, rows } = colsRowsOf(probeOut);

        // 2) the closed promise + the handle
        let closedResolve!: () => void;
        const closed = new Promise<void>((r) => { closedResolve = r; });
        const term = new ManagedTerminal(0, opts, wrapper, closed);

        // 3) the wrapper script
        await Bun.write(wrapper, wrapperScript(opts, cols, rows));
        await Bun.$`chmod 755 ${wrapper}`.quiet();

        // 4) spawn (the geometry rule under lock — the dclock pattern)
        await hc("lock");
        try {
            if (!opts.tiling) {
                await hc("rule", "once", `class=${klass}`, "floating=on", `focus=${opts.distracting ? "on" : "off"}`);
            } else if (opts.distracting) {
                await hc("rule", "once", `class=${klass}`, "focus=on");
            }
            const termBin = (await resolveTerminal()) ?? "alacritty";
            recordCall(termBin, ["--class", klass, "-e", "bash", wrapper]);
            Bun.spawn([termBin, "--class", klass, "-e", "bash", wrapper], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
        } finally {
            await hc("unlock");
        }

        // 5) identify + place (floating: bottom-right of the usable area)
        //    — patient: the first alacritty launch can take seconds
        if (!opts.tiling) {
            for (let i = 0; i < 40; i++) {
                await Bun.sleep(250);
                const win = await findOwnWindow(klass);
                if (win) {
                    await placeBottomRight(win, cols, rows);
                    if (opts.distracting) await hc("jumpto", win);
                    break;
                }
            }
        } else if (opts.distracting) {
            await Bun.sleep(400);
            const win = await findOwnWindow(klass);
            if (win) await hc("jumpto", win);
        }

        // 5) the focus-loss hide (distracting mode): a watcher
        if (opts.distracting && !opts.tiling) {
            void (async () => {
                while (!term._closed) {
                    const win = await findOwnWindow(klass);
                    if (!win) break;
                    const focused = await readFocusedWinid();
                    if (focused && focused !== win) {
                        await term.hide();
                        break;
                    }
                    await Bun.sleep(500);
                }
            })();
        }

        void (async () => {
            // reap: when the process disappears, resolve closed
            while (!term._closed) {
                const win = await findOwnWindow(klass);
                if (!win) break;
                await Bun.sleep(500);
            }
            try {
                Bun.spawnSync(["rm", "-f", wrapper]);
            } catch (e) { soft("fail-soft", e); }
            closedResolve();
        })();

        return term;
    }

    private _closed = false;

    async hide(): Promise<void> {
        const win = await findOwnWindow(this.opts.klass ?? OBSERVER_CLASS);
        if (win) await hc("set_attr", `clients.${win}.minimized`, "true");
    }

    async show(): Promise<void> {
        const win = await findOwnWindow(this.opts.klass ?? OBSERVER_CLASS);
        if (win) await hc("set_attr", `clients.${win}.minimized`, "false");
    }

    async focus(): Promise<void> {
        const win = await findOwnWindow(this.opts.klass ?? OBSERVER_CLASS);
        if (win) await hc("jumpto", win);
    }

    /** Re-measure the output bounds and resize (floating only). */
    async recompute(): Promise<void> {
        if (this.opts.tiling) return;
        const probe = Bun.spawn(["bash", "-c", this.opts.command], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
        const out = await new Response(probe.stdout).text();
        const { cols, rows } = colsRowsOf(out);
        const win = await findOwnWindow(this.opts.klass ?? OBSERVER_CLASS);
        if (win) await placeBottomRight(win, cols, rows);
    }

    async close(): Promise<void> {
        this._closed = true;
        const win = await findOwnWindow(this.opts.klass ?? OBSERVER_CLASS);
        if (win) await hc("close", win);
    }

    /** Class-level close (the toggle's close half): close the open
     *  observer window regardless of which handle spawned it. */
    static async closeByClass(klass: string): Promise<boolean> {
        const win = await findOwnWindow(klass);
        if (!win) return false;
        await hc("close", win);
        return true;
    }
}

// ---- the placement helpers ---------------------------------------------

async function readFocusedWinid(): Promise<string | null> {
    const r = await hc("attr", "clients.focus.winid");
    return r?.ok ? r.stdout.trim() : null;
}

export async function findOwnWindow(klass: string): Promise<string | null> {
    const clients = await listClients();
    return clients.find((c) => c.klass === klass)?.winid ?? null;
}

/** Bottom-right of the focused monitor's USABLE area (the polybar pad
 *  reserved) — the dclock geometry rule, via herbstutil's geometry.
 *  EXCEPTION-FIRST: an unresolvable herbstutil, an unreadable
 *  geometry, or a malformed shape THROWS — a default would silently
 *  place the observer wrong.
 *
 *  The herbstutil JSON shape (verified live):
 *    attributes.geometry = {x,y,width,height}  (numbers)
 *    attributes.pad_down/pad_up               (numbers) */
export async function placeBottomRight(winid: string, cols: number, rows: number): Promise<void> {
    const herbstutil = resolveUtility("herbstutil");
    if (!herbstutil) throw new ResolutionError("the herbstutil binary (needed for the monitor geometry)");
    const mon = await hcRaw(herbstutil, ["attr", "monitors.focus."]);
    if (!mon?.ok) throw new ResolutionError("the monitor geometry read (herbstutil attr monitors.focus.)");
    let attrs: any;
    try {
        attrs = JSON.parse(mon.stdout)?.attributes;
    } catch (e) {
        throw new ResolutionError(`the monitor geometry parse: ${e instanceof Error ? e.message : e}`);
    }
    const geo = attrs?.geometry;
    if (!geo || typeof geo.width !== "number" || typeof geo.height !== "number") {
        throw new ResolutionError(`the monitor geometry shape (got '${JSON.stringify(geo)?.slice(0, 80)}')`);
    }
    const padDown = typeof attrs.pad_down === "number" ? attrs.pad_down : POLYBAR_PAD_DOWN;
    const padUp = typeof attrs.pad_up === "number" ? attrs.pad_up : 0;
    const width = geo.width, height = geo.height;
    const cellW = 9, cellH = 18;
    const w = Math.min(width - 40, cols * cellW + 16);
    const h = Math.min(height - padDown - padUp - 20, rows * cellH + 16);
    const x = width - w - 10;
    const y = height - h - padDown;
    await hc("set_attr", `clients.${winid}.floating`, "true");
    await hc("set_attr", `clients.${winid}.floating_geometry`, `${w}x${h}+${x}+${y}`);
}

/** The user's terminal (Alacritty per the dots), resolvable: the
 *  HLWMI_TERMINAL override → $TERMINAL/$XTERM → alacritty. */
async function resolveTerminal(): Promise<string | null> {
    const candidates = [
        process.env.HLWMI_TERMINAL,
        process.env.TERMINAL,
        process.env.XTERM,
        "alacritty",
    ].filter(Boolean) as string[];
    for (const candidate of candidates) {
        const r = Bun.spawnSync(["bash", "-c", `command -v ${candidate} 2>/dev/null`], {
            stdout: "pipe", stderr: "ignore", stdin: "ignore",
        });
        const out = r.stdout.toString().trim();
        if (r.exitCode === 0 && out.startsWith("/")) return out;
    }
    return null;
}
