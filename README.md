# hlwmi — operator-priority API gateway for herbstluftwm

**Purpose.** Agents working through OpenCode can and do drive the
window manager. `hlwm` is the single sanctioned doorway: every
agentic herbstluftwm call is journaled, refusal-safe, and — most
importantly — **pausable**. The operator (the human at the keyboard)
always wins: one keybind suspends ALL agent interaction with the WM
intelligibly, hands the desktop back, and puts a persistent,
actionable notification on every interrupted session. The agents see
a precise refusal sentence (never a hang, never a silent failure),
retry safely when the suspension lifts, and resume exactly where they
stopped when the operator approves continuation.

**The daily loop (four keybinds):**

| key | effect | what you'll see |
|-----|--------|-----------------|
| `$Mod-o` (unlocked) | **suspend** — the daemon interrupts every running, *window-backed* OpenCode session (one that really has a terminal on some tag — headless `opencode run` agents are left alone), messages each one through the API, and arms ONE persistent notification per session + a "hlwm suspend engaged" notice | one notification per interrupted session ("bring to foreground" / "halt" actions) + the engage notice; agents hitting the WM get the §2 refusal; client windows flagged urgent |
| `$Mod-o` (locked) | **review** — minimize all dunst traffic, re-show every agent notification; no resume, no re-lock | the notification stack again, freshly armed |
| `$Mod-n` | **focus** — ONE refcount step back to the operator (the live WM is yours; agents stay frozen); at refcount 0 the daemon lifts the suspension entirely | — |
| `$Mod-u` | **unsuspend** — release the lock AND message every interrupted session "user has approved continuation" — the agents continue WITHOUT any further interaction from you | sessions proceed on their own |

Plus `$Mod-i` — the pre-existing peek-last-notification (moved off
`$Mod-n`). Sessions you park on the `suspended` tag are skipped by
`unsuspend` (they stay parked — §5 hygiene).

**What the notifications do.** Each agent notification is persistent
(it re-arms on expiry until the suspension ends) with two actions:
*bring to foreground* → `herbstclient jumpto` that agent's window;
*halt* → the session stays interrupted with NO auto-continue until
you submit a follow-up. The engage notice's action re-runs `review`.

**Expected notification count:** exactly *(window-backed running
sessions + 1 engage)* — no per-idle-session spam.

**While suspended,** every non-exempt `hlwm <anything>` exits nonzero
and prints the exact refusal sentence (see §2 of SPEC.md) — agents are
encouraged to pause and retry after `unsuspend`. `hlwm status` is the
truth serum: lock, refcount, owner, interrupted sessions, armed
notifications, and a stale-daemon BUILD MISMATCH warning if the
daemon ever runs older machinery than the CLI.


A bunli-built CLI (`hlwm`) that is the ONLY sanctioned channel through
which agents call herbstluftwm tooling, and that carries the operator
suspend/resume lock so the human can always take the WM back.

Deployed as `~/dots/opencode/.local/bin/hlwm` (source: this repo,
`github.com/akinevz2/opencode-hlwmi`).

> **v0.2.1 — the suspension daemon.** `hlwm suspend` now spawns a
> background supervisor daemon implicitly. Every other hlwm command
> talks to it through a named unix socket for authentication of
> subcommand delegation, status, and notification sync — see
> [docs/DAEMON.md](docs/DAEMON.md). No loop processes anywhere: the
> notification machinery lives IN the daemon, re-armed by one-shot
> reentrant socket callbacks. The socket (and the suspension with it)
> dies when `resume`/`unsuspend`/`focus`-to-zero lift the lock.

## Verbs

| verb | what it does |
|------|--------------|
| `hlwm <cmd> [...args]` | execs an allowed utility (herbstclient, herbstutil, herbctl) with args passed through |
| `hlwm suspend [--ensure '<expr>'] [reason...]` | HUMAN ONLY. spawn the suspension daemon (implicitly): ref-counted lock, the `suspended` tag, interrupt ALL running opencode sessions, message each via the API, arm one persistent notification per session |
| `hlwm focus` | decrement ONLY the WM lock side — the operator inspects the live WM while agents stay frozen; no resume, no re-interrupt; refcount 0 → the daemon lifts |
| `hlwm resume` | signal the daemon to lift: release the lock, WITHOUT messaging sessions (`--force` for a dead locking PID) |
| `hlwm unsuspend` | signal the daemon to lift AND message every interrupted session "user has approved continuation" (sessions parked on `suspended` are skipped, §5) |
| `hlwm review` | minimize all dunst notifications, re-show every agent-focus notification; no resume, no re-locking |
| `hlwm status` | lock state, refcount, owner, interrupted session ids, armed notifications (daemon-first, direct WM fallback) |
| `hlwm complete [prefix]` | the exhaustive enrolled completion surface (agent discovery + bash wiring) |

## The lock

`my_hlwmi_lock` — a root-level custom WM attribute (single source of
truth IN THE WM; this hlwm build has no `my` object, so the spec's
`my.hlwmi_lock` lands as `my_hlwmi_lock`). Value: `""` = unlocked,
otherwise `operator:<username>#<refcount>` (e.g. `operator:kine#2`).
The locking PID rides in `my_hlwmi_lock_pid` so `status` warns about a
crashed operator process and offers `hlwm resume --force` (§7).

While the lock is held, every non-exempt `hlwm <anything>` exits
nonzero and prints the EXACT §2 sentence (full argv as typed), then
marks each active opencode client's window urgent (no movement).

## Notifications (§4) — in the daemon, no loops

The daemon ARMS one dunstify-callback notification per interrupted
session (in order), then the "hlwm suspend engaged" one. Each context
action is a ONE-SHOT reentrant callback (`hlwm _notif-action <id>
<action>`) that posts through the named socket; the daemon performs
the action and RE-ARMS the same notification in-process:

- "bring to foreground" → `herbstclient jumpto <that agent's window>`
- "halt" → interrupt completely (stays interrupted; no auto-continue
  until a user follow-up)
- expiry re-arms too (the daemon watches the callback process exit)

`review` re-arms everything (no resume, no re-locking); lift kills
every armed notification — nothing lingers.

## Sessions

Enumerated ONLY through the opencode HTTP API (`opencode api` against
the background server) — never by scraping session state. Ordering:
oldest RUNNING first, most recently interacted with last.

## Build + deploy

```sh
make test          # bun test
make completions   # witness + enroll the completion surface
make build         # bunli build — the witness check runs first and
                   # FAILS if a witness changed or a utility is missing
make install       # build + install to ~/dots/opencode/.local/bin/hlwm
                   # + bash completion + stow -R -t $HOME opencode
```

The completion witness (§1) EXECUTES each allowed utility at compile
time (`herbstclient list_commands`, the herbstutil/herbctl help walks,
`herbctl completions --internal`) and enrolls the surface into
`src/completions/generated.ts` (checked in; regenerated by
`make completions`).
