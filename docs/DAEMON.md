# The suspension daemon (v0.2.1)

`hlwm suspend` spawns a supervisor daemon IMPLICITLY (detached). The
daemon is the only arbiter of a suspension; every other hlwm command
talks to it through a named unix socket. When the suspension is
lifted, the daemon — and the socket with it — die.

## Lifecycle

```
hlwm suspend ──spawn──> hlwm _daemon <operator>   (detached, one per suspension)
                          │
                          ├─ binds $XDG_RUNTIME_DIR/hlwmi/daemon.sock
                          ├─ writes $XDG_RUNTIME_DIR/hlwmi/daemon.json (0600:
                          │    pid, socket path, delegation TOKEN, startedAt)
                          ├─ takes the refcounted lock, adds the `suspended` tag
                          ├─ interrupts ALL running opencode sessions, journals them
                          └─ ARMS one notification per session (in order) + engage
                            
hlwm resume / unsuspend / focus(to-zero)
        └─ op over the socket ──> daemon performs the lift:
                release lock → kill armed notifications → rm socket+json → exit

SIGTERM/SIGINT to the daemon ──> the same lift (the "exit/kill signal" path)
```

## The named socket

- Path: `$XDG_RUNTIME_DIR/hlwmi/daemon.sock` (unix stream, JSON lines
  both ways: `{"op":...,"token":...}` → `{"ok":...}`).
- One request per connection; the daemon closes after each reply (no
  FD leaks).
- Ops: `ping`, `status`, `auth`, `notif-action`, `halt`, `decrement`,
  `lift`, `review`.

## Authentication of subcommand delegation

The daemon writes a random 32-byte token into `daemon.json` (mode
0600, same-user only). Every op MUST carry that token; the one-shot
notification callbacks (`hlwm _notif-action ...`) and the CLI verbs
read it from the sidecar. An unauthenticated op gets
`{"ok":false,"error":"unauthorized"}` — never a wedge.

## Startup hygiene (the new-daemon check)

A daemon about to start checks whether its named socket ALREADY
exists:

- live daemon behind it (ping answers) → the session is already
  suspended: `hlwm suspend` warns to STDERR **and** sends a dunst
  notification with the current status (owner, refcount, startedAt,
  interrupted sessions), and does NOT suspend again — there is
  absolutely no need to suspend a suspended session.
- stale socket file (the previous daemon crashed) → unlinked, the new
  daemon proceeds.

## No loops — the reentrant notification machinery

The notification state machine lives IN the daemon process:

- `arm(key, title)` spawns ONE `dunstify-callback` notification whose
  context actions are one-shot callbacks
  (`hlwm _notif-action <sessionID> <focus|halt|review>`); each
  callback posts `{"op":"notif-action"}` through the socket and exits.
- The daemon performs the action (`focus` → `herbstclient jumpto`,
  `halt` → interrupt + no-auto-continue, `review` → re-show all) and
  RE-ARMS the same notification — recursive re-entrancy until lift.
- An expiry (no selection → the callback process exits silently) is
  caught by the daemon's exit watcher, which re-arms.
- `lift` kills every armed notification process and clears the
  registry — nothing lingers after the suspension ends.

## Fail-soft fallbacks

The daemon is never a single point of failure:

- `status` falls back to the direct WM read (plus the dead-PID
  warning / `resume --force` offer).
- `resume`/`unsuspend`/`focus` fall back to the direct WM operations
  (and reap stray notification pid files) when no daemon answers — a
  crashed daemon must never leave a permanent lock either.
- The daemon mirrors its journal to `$XDG_RUNTIME_DIR/hlwmi/
  interrupted.json` so the fallback `status` can still list the
  interrupted sessions.

## Keybinds (the operator's hands)

- `$Mod-i` — peek last notification (`dunstctl history-pop`; moved
  off `$Mod-n`)
- `$Mod-n` — `hlwm focus` (operator inspects the live WM, agents frozen)
- `$Mod-o` — locked → `hlwm review`; unlocked → `hlwm suspend`
  (keybind spawns are accepted by the human gate: the parent chain
  `herbstclient`/`herbstluftwm` IS the operator's hand without a TTY)
- `$Mod-u` — `hlwm unsuspend`
