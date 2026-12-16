// src/lib/lock.ts — the suspend/resume refcount lock.
//
// Single source of truth: the WM attribute my_hlwmi_lock, value
// "<owner>#<refcount>" (e.g. "operator:kine#2"), "" = unlocked. The
// locking PID rides in my_hlwmi_lock_pid so `status` can warn about a
// crashed operator process.
//
// Atomicity: the refcount update itself is a SINGLE herbstclient
// attr write (the spec's hard rule); the read-then-write pair is
// serialized across concurrent hlwm processes with a flock held
// through the pair, so two suspends can never clobber each other and
// the WM write is never interleaved.

import {
    LOCK_ATTR,
    LOCK_PID_ATTR,
    ensureLockAttr,
    hc,
    parseLock,
    pidAlive,
    readAttr,
    readLockPid,
} from "./wm.js";
import { soft } from "./soft.js";
import { ensureRuntimeDir, runtimeFile } from "./runtime.js";

export interface LockState {
    locked: boolean;
    owner: string;
    username: string;
    refcount: number;
    raw: string;
    lockPid: number | null;
    lockPidAlive: boolean | null;
}

export async function readState(): Promise<LockState> {
    const raw = (await readAttr(LOCK_ATTR)) ?? "";
    const parsed = parseLock(raw);
    const lockPid = await readLockPid();
    return {
        locked: raw !== "",
        owner: parsed?.owner ?? "",
        username: parsed?.username ?? "",
        refcount: parsed?.refcount ?? 0,
        raw,
        lockPid,
        lockPidAlive: lockPid === null ? null : pidAlive(lockPid),
    };
}

export async function flock(): Promise<number> {
    await ensureRuntimeDir();
    return (await Bun.$`flock 5 ${runtimeFile("lock.flock")}`.quiet().nothrow()).exitCode;
}

export async function unflock(): Promise<number> {
    return (await Bun.$`flock -u 5 ${runtimeFile("lock.flock")}`.quiet().nothrow()).exitCode;
}

/** Run `body` inside the flock (read-modify-write serialization). */
export async function withFlock<T>(body: () => Promise<T>): Promise<T> {
    await flock();
    try {
        return await body();
    } finally {
        await unflock();
    }
}

async function write(value: string): Promise<void> {
    await ensureLockAttr();
    // the single atomic WM write — VERIFIED: a failed write would lie
    // about the lock state (the whole machine reads this attribute)
    const r = await hc("set_attr", LOCK_ATTR, value);
    if (!r?.ok) {
        throw new Error(`the lock write failed (set_attr ${LOCK_ATTR} '${value}'): ${r?.stderr?.trim() ?? "herbstclient unreachable"}`);
    }
}

/** Take/increment the lock (suspend). Sets the locking PID. */
export async function acquire(operator: string): Promise<number> {
    return withFlock(async () => {
        const raw = (await readAttr(LOCK_ATTR)) ?? "";
        const current = parseLock(raw);
        const refcount = (current?.refcount ?? 0) + 1;
        const owner = current?.owner || `operator:${operator}`;
        if (owner !== `operator:${operator}`) {
            throw new Error(
                `lock already held by ${owner} — suspend is a lock, not a takeover`,
            );
        }
        await write(`${owner}#${refcount}`);
        await ensureLockAttr();
        const pidWrite = await hc("set_attr", LOCK_PID_ATTR, String(process.pid));
        if (!pidWrite?.ok) soft("the lock pid write (non-fatal)", pidWrite?.stderr ?? "unreachable");
        return refcount;
    });
}

/** Decrement the lock WITHOUT clearing it (focus: operator inspects
 *  the live WM while agents stay frozen). Idempotent on zero. */
export async function decrement(): Promise<number | null> {
    return withFlock(async () => {
        const raw = (await readAttr(LOCK_ATTR)) ?? "";
        if (raw === "") return null;
        const current = parseLock(raw)!;
        const refcount = Math.max(0, current.refcount - 1);
        await write(refcount === 0 ? "" : `${current.owner}#${refcount}`);
        if (refcount === 0) await hc("remove_attr", LOCK_PID_ATTR).catch(() => {});
        return refcount;
    });
}

/** Unlock fully (resume). Idempotent guard: already unlocked → no-op. */
export async function release(): Promise<void> {
    return withFlock(async () => {
        const raw = (await readAttr(LOCK_ATTR)) ?? "";
        if (raw === "") return;
        await write("");
        await hc("remove_attr", LOCK_PID_ATTR).catch(() => {});
    });
}

/** resume --force: unlock regardless of the recorded PID liveness
 *  (a crashed operator process must never leave a permanent lock). */
export const forceRelease = release;

/** The PAUSE RESOURCE's op aliases (the machine's lock ops): engage =
 *  acquire; stepDown = decrement (the names the fold's context
 *  carries). */
export const engage = acquire;
export const stepDown = decrement;
