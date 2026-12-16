// src/lib/config.ts — hlwmi's static configuration.
//
// src/config/allowed-api.json — the wrapped utilities (the gateway's
// allowed surface). src/config/operator.json — the operator allowlist
// (suspend is HUMAN ONLY).

import allowedApi from "../config/allowed-api.json";
import operatorConfig from "../config/operator.json";

export interface AllowedUtility {
    name: string;
    path: string;
    completions: {
        method: string;
        witness: string[];
    };
}

export const ALLOWED_API = allowedApi as {
    $schema?: string;
    comment?: string;
    allow: AllowedUtility[];
};

export interface OperatorConfig {
    operators: string[];
    /** Suspend from a non-TTY context (wm keybinds spawn without a TTY).
     *  Default false: the terminal check stays strict. */
    allow_non_tty?: boolean;
}

export const OPERATOR_CONFIG = operatorConfig as OperatorConfig;

export function isAllowedUtility(name: string): AllowedUtility | undefined {
    return ALLOWED_API.allow.find((u) => u.name === name);
}

export function allowedNames(): string[] {
    return ALLOWED_API.allow.map((u) => u.name);
}
