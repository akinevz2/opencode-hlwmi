// src/lib/suspend-message.ts — THE exact §2 refusal text.
//
// While the lock is held, every guarded `hlwm <anything>` call exits
// nonzero and prints EXACTLY this sentence (with <argv> and <username>
// substituted). Agents parse it; no other output, no decoration.

export function suspendedMessage(argv: string, username: string): string {
    return (
        "hlwmi is currently suspended for agentic instrumentation by user request. " +
        `requested action ${argv} has not been rejected, but will not be executed, ` +
        "due to operation of the window manager being locked to operator priority by " +
        `${username}. you are encouraged to pause until normal operation is resumed, ` +
        "and on return to normal state, you are allowed to retry this and subsequent " +
        "commands, unless otherwise indicated."
    );
}

/** The operator verbs the guard always lets through (plus the hidden
 *  daemon internals: the suspension supervisor and the one-shot
 *  reentrant notification callbacks). */
export const GUARD_EXEMPT = new Set([
    "suspend",
    "focus",
    "resume",
    "unsuspend",
    "review",
    "status",
    "complete",
    "help",
    "--help",
    "--version",
    // hidden internals — the daemon + the reentrant notification
    // callbacks are a SEPARATE binary (hlwm-daemon), never on this surface
]);
