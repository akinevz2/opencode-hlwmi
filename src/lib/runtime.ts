// src/lib/runtime.ts — hlwmi's runtime state directory.
//
// $XDG_RUNTIME_DIR/hlwmi (default /run/user/<uid>/hlwmi): the
// interrupted-session journal, notification loop pid files and the
// flock file live here. WM-reported state stays in the WM; session
// state comes ONLY from the opencode API (no filesystem scraping of
// session data) — this dir holds only hlwmi's own ephemera.

import { soft } from "./soft.js";

const RUNTIME_BASE = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;

export const RUNTIME_DIR = `${RUNTIME_BASE}/hlwmi`;

export function runtimeFile(name: string): string {
    return `${RUNTIME_DIR}/${name}`;
}

export async function ensureRuntimeDir(): Promise<void> {
    try {
        await Bun.$`mkdir -p ${RUNTIME_DIR}`.quiet();
    } catch (e) {
        soft("ensureRuntimeDir mkdir", e);
    }
}

export async function readJson<T>(name: string, fallback: T): Promise<T> {
    try {
        return JSON.parse(await Bun.file(runtimeFile(name)).text()) as T;
    } catch {
        return fallback;
    }
}

export async function writeJson(name: string, value: unknown): Promise<void> {
    await ensureRuntimeDir();
    await Bun.write(runtimeFile(name), JSON.stringify(value, null, "\t") + "\n");
}

export async function readText(name: string): Promise<string | null> {
    try {
        return await Bun.file(runtimeFile(name)).text();
    } catch {
        return null;
    }
}

export async function writeText(name: string, text: string): Promise<void> {
    await ensureRuntimeDir();
    await Bun.write(runtimeFile(name), text);
}
