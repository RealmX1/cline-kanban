export function parseSingleByteRangeHeader(
	rangeHeader: string | string[] | undefined,
	totalByteLength: number,
): { status: 200; start: number; end: number } | { status: 206; start: number; end: number } | { status: 416 } {
	const raw = Array.isArray(rangeHeader) ? rangeHeader[0] : rangeHeader;
	if (!raw || raw.trim() === "") {
		return { status: 200, start: 0, end: Math.max(0, totalByteLength - 1) };
	}
	if (totalByteLength === 0) {
		return { status: 416 };
	}
	const match = /^bytes=(\d+)-(\d*)$/u.exec(raw.trim());
	if (!match) {
		return { status: 416 };
	}
	const start = Number.parseInt(match[1] ?? "", 10);
	const endRaw = match[2] ?? "";
	const end = endRaw === "" ? totalByteLength - 1 : Math.min(Number.parseInt(endRaw, 10), totalByteLength - 1);
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start >= totalByteLength ||
		end < start
	) {
		return { status: 416 };
	}
	return { status: 206, start, end };
}
