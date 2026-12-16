// src/lib/trace.ts — the call journal (wire for later introspection;
// keeps a bounded ring in memory + optional file echo via HLWMI_TRACE).

const calls: string[] = [];

export function recordCall(file: string, args: string[]): void {
    const line = `${file} ${args.map((a) => (a.includes(" ") ? `'${a}'` : a)).join(" ")}`;
    calls.push(line);
    if (calls.length > 500) calls.shift();
    const sink = process.env.HLWMI_TRACE;
    if (sink) {
        try {
            // append-and-close, never wedge the caller
            Bun.write(Bun.file(sink, { append: true }) as any, line + "\n").catch(() => {});
        } catch {
            /* fail-soft */
        }
    }
}

export function traceCalls(): readonly string[] {
    return calls;
}
