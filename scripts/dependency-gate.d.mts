export function resolveHostTestResourceGateRootDirectory(env?: NodeJS.ProcessEnv): string;
export function tryReserveDependencies(mode: "read" | "write", root?: string): (() => void) | null;
export function reserveDependencies(mode: "read" | "write", root?: string, signal?: AbortSignal): Promise<() => void>;
