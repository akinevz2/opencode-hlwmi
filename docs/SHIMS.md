# The .local/bin wrappers — agentic-session-aware shims (the plan)

## The idea

Every wrapped utility (`herbstclient`, `herbstutil`, `herbctl`) gets a
shim in `~/.local/bin` — AHEAD of the real binary on PATH — that:

1. checks whether the caller is an opencode/agentic session;
2. if agentic → exec `hlwm <utility> [...args]` (the gateway: guard,
   lock refusal, call journal);
3. if NOT agentic (the user's own shell, keybinds, scripts) → exec the
   REAL utility directly — the shell experience is untouched, zero
   added latency, no lock interference.

The real binaries stay at their absolute paths (see the resolve table
below); the shims shadow only PATH lookups.

## The agentic-session detection

Robust, cheap, in this order:

1. **Ancestry**: walk `/proc/<ppid>/comm` up (≤ 8 levels): any of
   `opencode`, `opencode-pty`, `bun`+`opencode` argv match, or an
   ancestor whose cmdline contains `opencode` → agentic.
   (This covers MCP wrappers spawned by the server AND `opencode run`
   subagent shells.)
2. **Env marker**: `OPENCODE=1` (opencode sets it in its own shells)
   or `HLWMI_AGENTIC=1` (our own spawnSelfDetached / MCP wrappers set
   it explicitly) → agentic, no ancestry walk needed.
3. **MCP wrapper scope**: the dots MCP wrappers
   (github-mcp-wrapper et al.) get `HLWMI_AGENTIC=1` from the adapter,
   so anything under them is agentic by definition.

Anything else (a login shell, herbstclient keybind spawn — the
keybinds already call hlwm directly where they must) → NOT agentic →
the real binary.

Note the TTY asymmetry: suspend stays human-gated inside the gateway;
the shims never loosen that — they only ROUTE.

## The resolve table (real binaries)

| shim | real binary |
|------|-------------|
| ~/.local/bin/herbstclient | /usr/bin/herbstclient |
| ~/.local/bin/herbstutil   | ~/.bun/bin/herbstutil |
| ~/.local/bin/herbctl      | ~/.local/bin/herbctl.real (stow artifact moved; the shim takes the herbctl name) |

`herbctl` needs the .real move because the stow artifact already owns
that name in ~/.local/bin — the adapter owns the rename (one-time,
part of this work), and the shim chain: herbctl → herbctl.real or
hlwm herbctl.

## The shim shape (one file, three names)

A single tiny script installed as three hardlinks/symlink names —
`~/.local/share/hlwmi/shims/hlwm-shim` + symlinks herbstclient,
herbstutil, herbctl → it. Bash, no deps, ≤ 30 lines:

```bash
#!/usr/bin/env bash
# hlwm-shim — route herbstluftwm tooling through the hlwm gateway
# when the caller is an opencode/agentic session; exec the real
# binary otherwise (the user's shell is unaffected).
set -euo pipefail
UTIL="$(basename "$0")"
case "$UTIL" in
  herbstclient) REAL="${HLWMI_REAL_HERBSTCLIENT:-/usr/bin/herbstclient}" ;;
  herbstutil)   REAL="${HLWMI_REAL_HERBSTUTIL:-$HOME/.bun/bin/herbstutil}" ;;
  herbctl)      REAL="${HLWMI_REAL_HERBCTL:-$HOME/.local/bin/herbctl.real}" ;;
  *) REAL="" ;;
esac

agentic() {
  [ "${HLWMI_AGENTIC:-}" = "1" ] && return 0
  [ "${OPENCODE:-}" = "1" ] && return 0
  local pid="$PPID" i
  for i in 1 2 3 4 5 6 7 8; do
    [ -r "/proc/$pid/comm" ] || return 1
    case "$(cat "/proc/$pid/comm")" in
      opencode*|opencode-pty*) return 0 ;;
    esac
    if grep -qa "opencode" "/proc/$pid/cmdline" 2>/dev/null; then return 0; fi
    pid="$(awk '{print $4}' "/proc/$pid/stat" 2>/dev/null || echo 1)"
    [ "$pid" -gt 1 ] || return 1
  done
  return 1
}

if agentic && [ -n "$REAL" ] && [ -x "$HOME/.local/bin/hlwm" ]; then
  exec "$HOME/.local/bin/hlwm" "$UTIL" "$@"
fi
exec "$REAL" "$@"
```

(The awk is noted here only because the final shim must avoid it per
AGENTS quirk #10 — the parsing moves to a `cut`-based stat split or a
tiny helper; the prototype above is for shape only.)

## Deployment + ordering

- The shims deploy from the dots opencode package
  (`opencode/.local/share/hlwmi/shims/`) — stow ships them into
  `~/.local/bin`, where they shadow the real names for PATH lookups.
- PATH precedence is already correct for ~/.local/bin (the dots env
  puts it first); /usr/bin/herbstclient only wins for absolute-path
  callers, which is EXACTLY the escape hatch we want for emergencies.
- The herbctl rename (`herbctl` → `herbctl.real`) belongs to the
  herbctl submodule deploy — flagged to the user; until then the shim
  for herbctl ships but herbctl's own adapter must cooperate.

## Rollout steps (the work items)

1. `hlwmi shims` — write the shim generator into the hlwmi source
   (`src/scripts/shim.ts` emitting the bash above, no awk), enroll in
   `make build`; adapter deploys to
   `dots/opencode/.local/share/hlwmi/shims/`.
2. herbctl `.real` rename in the herbctl adapter + shim link.
3. Verify matrix:
   - user shell: `herbstclient attr tags` → real binary, fast path;
   - `opencode run` shell: same command → routed through hlwm
     (traces in `$XDG_RUNTIME_DIR/hlwmi/` + the §2 lock refusal while
     suspended);
   - keybinds: unaffected (they call `~/.local/bin/hlwm` directly);
   - `dunstify-callback` loops: unaffected (herbstclient jumpto calls
     go direct — they are operator-hand actions, not agentic).
4. Document in dots AGENTS.md quirks (#2 generalizes: "close windows
   ONLY through herbctl remove" becomes "agents' herbstluftwm calls
   route through hlwm — the shims do it implicitly for opencode
   sessions").

## Known limits (stated, not hidden)

- An agent shelling out via `bash -c 'env -i ...'` or a chroot loses
  the marker and the ancestry → escapes the gateway. Mitigation: the
  gateway journal + `hlwm status` still shows the lock; the shims are
  best-effort ROUTING, the LOCK remains the true enforcement.
- Processes spawned with an absolute path (/usr/bin/herbstclient)
  bypass PATH and thus the shim — deliberate escape hatch.
