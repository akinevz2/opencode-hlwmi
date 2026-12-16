// src/lib/build-meta.ts — THE version provenance (shared by BOTH
// binaries).
//
// Both artifacts import THIS module: package.json's version + the
// build-generated src/generated/build-id.json (git sha + builtAt —
// rewritten by every build via scripts/build-meta.ts). Two binaries
// from the same build carry the SAME build id; invocation-time code
// compares them (assertDaemonFresh) so a stale daemon built from an
// earlier commit is caught before it supervises a suspension.

import { version } from "../../package.json";
import buildId from "../generated/build-id.json";

export interface BuildMeta {
    version: string;
    sha: string;
    builtAt: string;
}

export const BUILD: BuildMeta = {
    version,
    sha: buildId.sha,
    builtAt: buildId.builtAt,
};

export function buildLabel(): string {
    return `hlwm ${BUILD.version} (${BUILD.sha} @ ${BUILD.builtAt})`;
}

/** The invocation-time freshness assertion: the daemon's recorded
 *  build (daemon.json .build) vs THIS binary's build. Returns null
 *  when fresh/unknown-legacy, or a human warning when stale. */
export function daemonFreshnessWarning(meta: { build?: Partial<BuildMeta> } | null): string | null {
    const daemonBuild = meta?.build;
    if (!daemonBuild?.sha) return null; // legacy meta from an older build — not provable
    if (daemonBuild.sha !== BUILD.sha || daemonBuild.builtAt !== BUILD.builtAt) {
        return (
            `hlwmi: BUILD MISMATCH — the running daemon was built from ${daemonBuild.sha} @ ${daemonBuild.builtAt}, ` +
            `this binary from ${BUILD.sha} @ ${BUILD.builtAt}. Resume/unsuspend through it would supervise with ` +
            `stale machinery — run 'make build' + redeploy, then re-suspend.`
        );
    }
    return null;
}
