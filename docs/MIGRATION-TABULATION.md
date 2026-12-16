# hlwm migration tabulation — plugins → plan documents → work remaining

The per-plugin review plans were produced by `rarebox/unsloth/GLM-4.7-Flash-GGUF:MXFP4_MOE`
subagents (one at a time, 24GB VRAM limit), one exhaustive plan per plugin
deployment source. Counts below are VERIFIED against grep sweeps of the
source trees (the plans' own numbers crossed-checked; the plan doc
itself excluded from every sweep).

## The tabulation

| plugin | deployment source | plan document | files with hlwm usage | verified hits |
|--------|-------------------|---------------|----------------------:|--------------:|
| opencode-screencast | `~/dots/opencode/.local/share/depends/opencode-screencast` | `HLWM-USAGE-PLAN.md` (repo root, 361 lines) | index.ts (14), README.md (10), ANALYSIS.md (9), scenario.ts (2), scenario-1.md (1), bin/screencastctl (59!), bin/screencast-actor-watcher (1), bin/screencast-advance-watcher (1) | **97** |
| opencode-hlwm-orchestrator | `~/dots/opencode/.local/share/opencode-hlwm-orchestrator` | `HLWM-USAGE-PLAN.md` (repo root, 177 lines) | plugin/index.ts (9), README.md (9), skill/orchestrate/SKILL.md (8), docs/STATES.md (3) | **29** |
| opencode-engage | `~/dots/opencode/.local/share/opencode-engage` | `HLWM-USAGE-PLAN.md` (repo root) | packages/engage-tui/src/legacy.ts (8), src/registry/placement.ts (7), packages/engage-tui/src/panel/hlwm.ts (7), src/panel/watchdog.ts (2), src/infra/notify.ts (2), src/cli.ts (2), src/panel/window.ts (1), src/console/mini.ts (1) | **30** |

## The shape of the work

1. **bin/screencastctl (59 hits) is the single biggest surface** — the
   bash hub for the whole screencast plugin. Migrating it means the
   plugin's `ctl()` layer already calls `hlwm` in places (index.ts
   uses `["hlwm", ...]` directly today!) — the bash hub is the
   remaining raw surface.
2. **engage already has a natural seam**: its plan proposes a unified
   `src/registry/hlwm.ts` wrapper module — 8 call sites collapse into
   one module swap (placement.ts, hlwm.ts plumbing, window.ts,
   watchdog.ts, notify.ts, cli.ts, legacy.ts, mini.ts).
3. **orchestrator is mostly DOC + the spawn layer in plugin/index.ts**
   (herbctl spawns + the skill/README instructions the agent follows —
   the docs must be rewritten to speak hlwm).
4. **Classification across all three**: ~35% TOOL (agent-facing), ~40%
   CODE (Bun.spawn/exec + bash), ~25% DOC/SKILL (instructions the
   agent follows — these need prose rewrites to route through hlwm).

## The shim layer (docs/SHIMS.md)

The .local/bin agentic-session-aware shims (drafted: ancestry walk +
HLWMI_AGENTIC/OPENCODE markers; real binaries at absolute paths; the
user's shell untouched) would absorb ALL the CODE/TOLL surfaces
mechanically — the plugins' `herbstclient ...` calls made from inside
opencode sessions route through the gateway with ZERO per-plugin code
changes. The DOC/SKILL rewrites remain manual (the instructions must
tell the agent to use hlwm explicitly, and the plans enumerate them).

Sequencing recommendation: shims FIRST (mechanical, one deploy),
then the DOC/SKILL rewrites per plan, then the deep CODE refactors
(screencastctl hub, engage's unified wrapper) with the regression
tests each plan proposes.
