export function isAbortError(error: unknown): boolean {
	const visited = new Set<unknown>();
	let current: unknown = error;
	while (current !== null && current !== undefined && !visited.has(current)) {
		visited.add(current);
		if (current instanceof DOMException && current.name === "AbortError") {
			return true;
		}
		if (current instanceof Error) {
			if (current.name === "AbortError") {
				return true;
			}
			current = (current as { cause?: unknown }).cause;
			continue;
		}
		if (typeof current === "object") {
			const record = current as { name?: unknown; cause?: unknown };
			if (record.name === "AbortError") {
				return true;
			}
			current = record.cause;
			continue;
		}
		break;
	}
	return false;
}
