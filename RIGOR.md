# rigor

## pairs
- suspend <-> resume/unsuspend/focus: src/commands/{suspend,resume,unsuspend,focus}.ts <-> src/lib/lock.ts, daemon/server.ts
- notify arm <-> notif-action callback: lib/notify.ts + daemon/server.ts <-> lib/daemon/client.ts
- build provenance <-> daemon meta: src/lib/build-meta.ts <-> lib/daemon/{server,protocol}.ts
- enrolled completions <-> live utilities: src/completions/generated.ts <-> scripts/witness.ts
- shim deploy <-> gateway recursion guard: src/scripts/shim.ts + lib/self.ts <-> src/index.ts
- window-tie <-> interrupted journal: lib/{wm,probe}.ts <-> daemon/server.ts + lib/interrupted.ts

## invariants
- a held lock makes every non-exempt hlwm call exit nonzero with the EXACT §2 sentence.
- the lock value is always "operator:<user>#<n>" or ""; refcount updates are single set_attr writes.
- a lifted suspension leaves NO armed notification, NO journal, NO socket, NO meta file.
- a daemon supervising a suspension must outlive runSuspension returning (keep-alive).
- the CLI must refuse a daemon whose build id differs from its own (BUILD MISMATCH).
- notification actions arrive as the VISIBLE item text; behavior maps from the label.
- every hlwm-internal spawn tree carries HLWMI_INNER=1; no shim may route it back.
- the wrapped utilities are spawned via resolveUtility only (absolute, shim-skipped).
- a session is tracked (interrupted/notified) only when it has an existing terminal window.
- both binaries carry the same version+sha+builtAt from the shared build-meta module.
- no discarded await outcomes: an await of an outcome-returning call is checked, assigned, or explicitly voided (lint I11).
- the witness check fails the build when any allowed utility's surface changes.

## invariants (cont.)
- no empty catch handlers: every catch acts (soft-log) or throws — lint I7.

## findings
- [ ] R1 | daemon/server.ts lift | killed blocker leaves the dunst popup on screen; lift must close the stack | guard: manager cancelAll + dunstctl close-all
- [ ] R2 | daemon/server.ts notifAction | item text vs internal key mismatch made all actions no-ops | guard: label mapping + journal receipt
- [ ] R3 | lib/self.ts detached spawn | stdio-ignore detached daemon died silently; spawn must be herbstclient spawn | guard: integration test + journal assert
- [ ] R4 | wm.ts resolveUtility | Bun.file().exists() is a Promise; bare use returned a nonexistent candidate | guard: statSync + lint I2
- [x] R5 | wm.ts matchWindowForTitle | undefined API session title crashed the arm | guard: null-safe + type, verified in build
- [x] R2 | daemon/server.ts | item text vs internal key mismatch made all actions no-ops | guard: label mapping + journal receipt
- [x] R4 | wm.ts resolveUtility | Bun.file().exists() is a Promise; bare use returned a nonexistent candidate | guard: statSync + lint I2
- [ ] R6a | lib/resources/* | the event-driven resource layer (hooks/pause/notify-manager/observer) needs a live cycle test | guard: pending

- [x] R8 | daemon/server.ts runSuspension | discarded interrupt/sendSynthetic outcomes — a failed interrupt was a silent miss | guard: lint I11 (verified outcomes; the deliberate discards explicit-void)

## waived
- suspend TTY gate: keybind spawns (herbstclient ancestry) accepted as the operator's hand — by design.
- [x] R7 | daemon/server.ts | duplicate consumer registration crashed the daemon at startup (Mod-o dead) | guard: lint I9 (duplicate literal scan)
