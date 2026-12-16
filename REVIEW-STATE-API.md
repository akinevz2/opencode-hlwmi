# REVIEW-STATE-API.md — the state-transition & API-completeness machinery

**Scope:** `src/lib/resources/{pause-machine,handlers,monoid,hooks,pause,ensure}.ts` plus the
surfaces that exercise them (`src/lib/daemon/server.ts`, `src/lib/lock.ts`, the CLI verbs,
`scripts/{lint-invariants,witness}.ts`, `tests/`), verified against `RIGOR.md`.

**Method:** full source read + cross-reference grep. Shell/test execution was unavailable in
this session; runtime claims below are derived from code paths and are marked where a live
repro would confirm them.

---

## 1. Transition-table verification (`pause-machine.ts`)

Declared space: 3 states (`unlocked|engaged|focused`) × 5 events
(`SUSPEND|FOCUS|RESUME|UNSUSPEND|SIGNAL`) = **15 keys**.

### 1.1 Coverage — complete

Every pair is present in `TRANSITIONS` (lines 62–78):

| state\event | SUSPEND | FOCUS | RESUME | UNSUSPEND | SIGNAL |
|---|---|---|---|---|---|
| `unlocked` | `pause:suspend` → engaged | `[]` → unlocked | `[]` → unlocked | `[]` → unlocked | `[]` → unlocked |
| `engaged` | `pause:refuse` → engaged | `pause:focus` → engaged\* | `pause:recall` → unlocked | `pause:recall`,`pause:continuation` → unlocked | `pause:recall` → unlocked |
| `focused` | `pause:refuse` → focused | `pause:focus` → focused\* | `pause:recall` → unlocked | `pause:recall`,`pause:continuation` → unlocked | `pause:recall` → unlocked |

\* = the dynamic edge: `stepDown` transitions to `unlocked` itself when refcount hits 0,
overriding the static `next` — the override logic in `fire()` (lines 113–116: static `next`
applies only when the fold left the state untouched) is correct for this case.

A missing key throws `ResolutionError` (line 104) — the "missing transition throws" contract
holds. The `hasConsumer` pre-check before each dispatch (lines 108–110) prevents partial
folds from starting on an unbound message.

### 1.2 Semantics — verified per row

- `unlocked:SUSPEND → [assert-unlocked, run-suspension] → engaged` — correct; the guard is
  redundant with the static table but protects the fold against mid-fold state changes.
- `engaged:SUSPEND → pause:refuse → throw` — correct refusal (no transition, error to the CLI).
  Note the CLI pre-checks the lock (`suspend.ts:66–74`), so this row is defense-in-depth.
- `unlocked:{FOCUS,RESUME,UNSUSPEND,SIGNAL} → [] → unlocked` — legitimate identity folds;
  matches the CLI fallbacks' idempotence ("already unlocked → no-op").
- `engaged/focused:{RESUME,UNSUSPEND} → [recall] (+ [continuation]) → unlocked` — correct
  decomposition; continuation messaging only on UNSUSPEND matches `resume` vs `unsuspend`.
- Initialization: `PauseMachine.fromLock()` adopts a held lock as `engaged` — matches the
  "daemon born into a held lock" handover in `runDaemon` (`daemon-init:machine`).

### 1.3 Finding F7 (P2): `focused` is unreachable — 6 dead rows

No transition in the table **enters** `focused`; the header comment
(`unlocked → engaged ⇄ focused`) describes a machine that does not exist. The
refcount>1 vs refcount==1 distinction lives only in the WM attr, never in the machine.
Either FOCUS should model `engaged → focused` (operator watching) or the state and its 6
rows should be deleted. As written, a third of the table is untestable dead data.

### 1.4 Finding F3 (P1): static `next` applied *after* the fold enables a state desync

`fire()` dispatches the messages **before** reading `before = this.state` and applying the
static `next`. During `unlocked:SUSPEND`, the fold (`runSuspension`) takes the lock and runs
a seconds-long interrupt/notify sequence while `machine.state` still reads `unlocked`. A
`daemon:decrement` (FOCUS) arriving mid-fold decrements 1→0, releases the lock, and
transitions the machine to `unlocked`; when the SUSPEND fold then completes, `before` is
re-read as `unlocked` and `transitionTo("engaged")` fires — **the machine is `engaged` with
an empty lock attr**. Consequences:

- the guard (`guard.ts` reads the lock attr) stops refusing — agents run free;
- the next `suspend` is refused (`engaged:SUSPEND → pause:refuse`);
- `ensureDaemonForLift()` returns `null` (lock empty) so no CLI verb can route a lift to the
  wedged daemon; only SIGTERM recovers it.

Fix: transition to the target state **before** the fold (the fold's postcondition is then
re-assertable), or re-derive the post-fold state from `readState()` instead of the static
`next`. (Single-threaded event loop notwithstanding, the fold awaits many async steps —
the window is wide.)

---

## 2. Consumer registry completeness (`handlers.ts` + `server.ts`)

`handlers.ts` itself is sound: `consumer()` refuses duplicates, `dispatch()` throws
`ResolutionError` on a missing name, `hasConsumer` supports the pre-check. The socket path
(`server.ts:330–350`) is a clean single dispatch with a data-driven `AUTHFREE` gate.

### 2.1 Socket op → consumer matrix

| op | consumer | auth | behavior |
|---|---|---|---|
| `ping` | ✓ 357 | free | liveness probe |
| `auth` | ✓ 360 | free | token check |
| `status` | ✓ 363 | free | `state()` |
| `notif-action` | ✓ 366 | token | manager resolve → callback dispatch |
| `observer-toggle` | ✓ 372 | token | open/dismiss observer |
| `suspend` | ✓ 392 **and** 420 | token | **F1 — registered twice** |
| `decrement` | ✓ 405 | token | FOCUS event |
| `lift` | ✓ 412 | token | RESUME/UNSUSPEND event |
| `review` | ✓ 438 | token | re-arm all notifications |

Unknown op → `{ok:false,"unknown op …"}`; unauth op → `unauthorized`; handler exceptions →
`{ok:false,error}` without wedging the socket. That side is complete.

### 2.2 Finding F1 (P0): `daemon:suspend` registered twice → the daemon dies at birth

`registerConsumers()` registers `consumer("daemon:suspend", …)` **twice**
(`server.ts:392` and `server.ts:420`). `consumer()` throws
`handler: duplicate consumer 'daemon:suspend'` on the second call; `registerConsumers()` is
invoked from the `Supervisor` constructor, so `new Supervisor(operator)` in `runDaemon()`
throws and the daemon process dies **before** `daemon-init:bind`. The two blocks are also
semantically divergent — the first (392) calls `this.runSuspension()` directly (bypassing
the machine, so no `engaged:SUSPEND` refusal and no `hlwmi_state` announcement); the second
(420) is the v0.3.0 machine-driven SUSPEND with rollback. The first block is the
superseded leftover and should be deleted. (This is a runtime throw, not a compile error —
Bun does not flag it, and there is no typecheck step in `make build`; a machine cycle test
would have caught it immediately — see §5/R6.)

### 2.3 daemon-init steps — complete

`daemon-init:{deps,bind,meta,machine,ready}` are all registered and dispatched in a declared
sequence (`server.ts:517–570`); `ready` is announced **after** the machine is hosted, so the
CLI's `ensureDaemon` handshake cannot proceed past a half-initialized daemon. Good.

---

## 3. Message/fold completeness (`monoid.ts`, `pause-machine.ts`)

`monoid.ts` is correct and small: identity = empty op, `combine` = Kleisli composition,
`foldOps` = left-to-right reduce, `guard` throws on predicate failure, `bindMessages`
registers each message as a fold. Every message named by the transition table is bound:

- `pause:suspend` = `[assertUnlocked, runSuspension]` ✓
- `pause:refuse` = `[throwAlreadySuspended]` ✓
- `pause:focus` = `[stepDown]` ✓
- `pause:recall` = `[release, cancelNotifications]` ✓
- `pause:continuation` = `[continuationPrompts]` ✓
- `pause:no-op` = `[]` — bound but referenced by no transition (intentional identity row).

Findings:

- **F2 (P1) — the FOCUS dynamic edge never cancels notifications.** `pause:focus` is only
  `[stepDown]`. At refcount 0 it releases the lock and transitions to `unlocked`, but
  `pause:recall` (release + `cancelNotifications`) is not part of this fold. `daemon:decrement`
  then tears down socket/meta while the armed dunst notifications are never retired —
  `NotifyManager.cancelAll()` (which includes the R1 `dunstctl close-all` guard,
  `notify-manager.ts:184–189`) never runs on this path. This is exactly R1's symptom
  ("killed blocker leaves the dunst popup on screen") on the focus-to-zero lift, and it
  violates the RIGOR invariant "a lifted suspension leaves NO armed notification". Fix: add
  `cancelNotifications` to the `pause:focus` sequence (it is idempotent) or route
  `onLifted("machine")` through `cancelAll()`.
- **F5 (P1) — partial folds have no compensation.** `pause:recall` = `[release,
  cancelNotifications]`: if `release` succeeds and a later op throws, the lock is `""` while
  the machine stays `engaged` — the daemon stays alive (no teardown), notifications stay
  armed, and per §1.4 the recovery route via `ensureDaemonForLift` is unreachable. Same shape
  for `pause:continuation` (`notifyContinuation` → `sendPrompt` can throw after the lock is
  already released). Exception-first is honored, but the fold needs compensating actions or a
  re-derive-from-lock postamble.
- Minor: `PauseOpCtx.lock.engage` is wired but never invoked by any op (`runSuspension`
  acquires via `../lock.js` directly) — dead wiring that suggests the engage step was meant to
  be a fold op.

---

## 4. Supporting machinery

### 4.1 `hooks.ts` — sound

Singleton stream child with capped backoff respawn (`__stream_up`/`__stream_down` events),
tab-separated parse with buffer reassembly, per-subscriber try/catch (logs, never swallows),
`once()` with timeout + unsubscriber. Pump is recursion-based per the I8 rule. The write
side spawns `herbstclient emit_hook` per call through `resolveUtility` (absolute, shim-
skipped) — I2-clean.

### 4.2 `pause.ts` — dead module (F8, P2)

`AgenticPause` has **no callers**: `getPauseResource`, `announceRefusal`, `onceLifted`,
`onceReady` are unreferenced outside the file. It announces `hlwmi_paused`/`hlwmi_lifted`
while the machine announces `hlwmi_state` — and **nothing in this codebase subscribes to any
of the three** (cross-process subscribers are legitimate by design, but the repo currently
carries two competing hook vocabularies, one of them dead). Delete `pause.ts` or make the
machine's announcements the single vocabulary.

### 4.3 `ensure.ts` — correct, with one sharp edge

- `ensureDaemon`: alive + fresh → return; alive + stale → throw (BUILD MISMATCH — the RIGOR
  invariant, also enforced at the four CLI touchpoints by lint I6); dead → launch + await the
  `hlwmi_daemon_ready` hook (cross-process via the WM bus — correct) + re-check freshness.
  No silent nulls anywhere. ✓
- `ensureDaemonForLift`: locked-only daemon requirement, unlocked → `null` — matches the
  table's identity rows. **Sharp edge (feeds F3/F5):** once the machine desyncs (engaged +
  empty lock), every lift verb takes the fallback path and never reaches the wedged daemon.
- `assertDaemonDependencies`: loud death at startup — ✓.

### 4.4 Lock semantics (`lock.ts`) — invariant 13 holds

Every refcount update is a single `set_attr` write inside a flock-serialized read-modify-
write; `decrement` clears the attr and the pid attr at 0; `release` is idempotent;
`resume --force` aliases it. One robustness note: `parseLock(raw)!` in `decrement`
(`lock.ts:101`) non-null-asserts a possibly-garbage attr value — a hand-corrupted lock value
crashes the fold with a TypeError instead of failing loudly via `ResolutionError`.

---

## 5. Gate coverage vs `RIGOR.md`

| RIGOR invariant | Enforced by | Verdict |
|---|---|---|
| lock ⇒ nonzero exit + exact §2 sentence | `guard.ts` + `tests/lock.test.ts` (exact sentence) | ✓ covered |
| lock value `operator:<user>#<n>` / `""`; single `set_attr` | `tests/lock.test.ts` (parse), code discipline for the write | ◑ parse tested; "single write" not machine-checked |
| lift leaves NO notification/journal/socket/meta | `NotifyManager.cancelAll` (incl. `dunstctl close-all`), `teardown()` sweep | ✗ **F2**: FOCUS dynamic edge skips cancelAll; SUSPENDED_TAG is added (`server.ts:158`) and never removed anywhere |
| daemon outlives `runSuspension` | `await new Promise(() => {})` keep-alive | ◑ no test |
| BUILD MISMATCH refusal | `ensure.ts` freshness throws + lint **I6** touchpoints | ✓ covered |
| actions arrive as visible item text | `dispatchAction` label mapping (R2 fix) | ◑ no test |
| `HLWMI_INNER` spawn-tree guard | lint **I1/I3/I4/I5** | ✓ covered |
| wrapped utilities via `resolveUtility` only | lint **I2** | ✗ **F10**: bypassable via constants (`hc()`: `resolveUtility(HERBSTCLIENT) ?? HERBSTCLIENT` falls back to the bare name at runtime; the lint only matches string literals) |
| window-tied tracking only | `runSuspension` filter | ◑ no test |
| shared version+sha+builtAt | lint **I6** + build-meta | ✓ covered |
| witness fails on utility-surface change | `scripts/witness.ts check` wired into `make build` | ✓ covered |
| no empty catch (I7) | lint I7 | ◑ regex `[^}]*` misses catch bodies containing nested braces (false negatives) |
| non-terminating loops (I8) | lint I8 | ✓ covered |
| **R6** live cycle test for the resource layer | — | ✗ still open; there is **no test at all** for pause-machine/handlers/monoid/hooks/pause/ensure (tests/ covers only lock parse, §2 sentence, session ordering). A pure in-memory cycle test (fake lock ops + sup) would have caught **F1** and **F2** |

### Additional gate defects (F10, P3)

- **lint I1:** the `spawnSelfDetached(` branch can never produce a failure — the outer `if`
  matches it, but the inner push requires the bare-literal `hlwm` match too. Dead check.
- **lint I2:** literal-only matching is bypassed by constant-based spawns (above). Either
  ban the bare-name fallback in `hc()` (`wm.ts:104`) or grep for the `?? HERBSTCLIENT` shape.
- **lint I7:** `catch\s*(...)?\s*\{([^}]*)\}` stops at the first `}` — nested-brace catch
  bodies (e.g. a try/catch inside a catch) are invisible to it.
- `scripts/lint-invariants.ts` declares `function* walk` **twice** (lines 36–47 and 52–63,
  identical). Legal for function declarations at runtime (second shadows first) but it is a
  duplicate-definition error under tsc and a copy-paste hazard.
- `dunstctl`/`dunstify` spawns bypass `resolveUtility` (consistent with each other, outside
  the wrapped-utility allowlist — acceptable, but deserves an explicit exemption note so a
  future I2 tightening doesn't break them).

---

## 6. Consolidated findings

| # | Sev | Where | Finding |
|---|---|---|---|
| F1 | **P0** | `server.ts:392` + `:420` | `daemon:suspend` registered twice; `consumer()` duplicate guard throws in the Supervisor constructor → daemon dies before bind. Delete the first (pre-machine) block. |
| F2 | **P1** | `pause-machine.ts:203` (`pause:focus`), `server.ts:405` | FOCUS→refcount-0 dynamic edge lifts without `cancelNotifications` → armed dunst popups survive (R1's guard exists in `cancelAll` but is not wired here). Violates "lift leaves NO armed notification". |
| F3 | **P1** | `pause-machine.ts:113–116` | Static `next` applied after a long fold → SUSPEND/FOCUS race yields `engaged` machine with an empty lock; recovery path (`ensureDaemonForLift`) unreachable while wedged. Transition before the fold, or re-derive from `readState()`. |
| F4 | **P1** | `server.ts:147–176, :282` | The journal is only mirrored to disk in the `focus-resume` action path; a daemon crash mid-suspension leaves `interrupted.json` empty → resume/unsuspend fallback (and `status`) has nothing to message. `saveJournal` in `runSuspension`; `clearJournal` in `teardown`. |
| F5 | **P1** | `pause-machine.ts:204` | `pause:recall`/`pause:continuation` are partial-fold-prone: release succeeds, later op throws → unlocked lock + engaged machine + alive daemon, no compensation, no retry route. |
| F6 | P2 | `server.ts:446–459`, `focus.ts:24` | `state()` hardcodes `locked:true` and reports a never-refreshed `lockRefcount`; `daemon:decrement` replies with the pre-decrement refcount, so `focus` never sees 0 via the daemon and prints "agents stay frozen" after an actual lift. |
| F7 | P2 | `pause-machine.ts:62–78` | `focused` state unreachable (no entering transition); 6 of 15 table rows dead; header comment misdescribes the machine. |
| F8 | P2 | `pause.ts` (whole module), `pause-machine.ts:31–37,44`, `server.ts:37,514` | Dead abstraction layer: `AgenticPause` unused; `hlwmi_paused/hlwmi_lifted` vs `hlwmi_state` competing vocabularies, no in-process subscribers for any; `PauseContext.{ensure,force}` unused; `lock.engage` never invoked; `runDaemon`'s `adopt` param dead; `PauseMachineHost` imported as a type but never exported (tsc would fail; the build has no typecheck step). |
| F9 | P2 | `server.ts:523–544`, `:411`, `:158` | Socket is bound (init:bind) before the machine is hosted (init:machine) — an op in that window hits `this.machine === null` (TypeError → `internal error`); `daemon:lift` silently maps any unknown mode to RESUME (a `mode:"unsupend"` typo lifts without continuation); `SUSPENDED_TAG` added but never removed. |
| F10 | P3 | `scripts/lint-invariants.ts` | I1 `spawnSelfDetached` branch dead; I2 bypassable via constants (`hc()` bare-name fallback, `wm.ts:104`); I7 regex misses nested-brace catches; duplicate `walk` declarations (lines 36/52). |

Cosmetic: `AUTHFREE` is declared interleaved between imports (`server.ts:42`) — move it below
the import block; `package.json`'s `completions` script points at `src/scripts/witness.ts`
but the script lives at `scripts/witness.ts` (the Makefile target is correct).

---

## 7. Verdict

The declarative skeleton is genuinely good: the transition table is **complete over its
declared state/event space** (15/15 with a correct dynamic-edge override), the consumer
registry's throw-on-missing and throw-on-duplicate semantics are exactly right, the monoid
fold is minimal and correct, and `ensure.ts` honors the causal-acquisition contract including
BUILD MISMATCH. The failures are all at the **seams**: a leftover duplicate registration that
kills the daemon at birth (F1), a fold that completes after the state it guards (F3), a
dynamic edge that skips the fold's cleanup half (F2), and a gate layer whose literal-only
regexes can be bypassed (F10). Every one of F1–F3 would be caught by the still-pending R6
live cycle test with an in-memory fake lock — that test is the single highest-leverage
follow-up, followed by deleting the first `daemon:suspend` block.
