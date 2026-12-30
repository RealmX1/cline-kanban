import { createHmac } from "node:crypto";
import { z } from "zod";
import { derive } from "./envelope";
import { devicePath } from "./preferences";

const count = z.int().nonnegative();
const category = z.enum(["text", "test", "recognition", "speech"]);
const row = z.strictObject({
	fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
	date: z.iso.date(),
	category,
	requests: count,
	success: count,
	failure: count,
	input: count,
	missingInput: z.boolean(),
	output: count,
	missingOutput: z.boolean(),
	seconds: z.number().nonnegative(),
	characters: count,
});
type Row = z.infer<typeof row>;
export const report = z.strictObject({
	started: count,
	asOf: count,
	rows: z.array(row),
	tracked: z.array(z.string().regex(/^[a-f0-9]{64}$/u)),
});
type Report = z.infer<typeof report>;
type Meter = { device: string; key: Buffer; excluded: string[]; report: Report };
let current: Meter | undefined;
let root: string | undefined;
export function snapshotUsage(state: { device: string; usage: Report }) {
	if (current && root === devicePath() && current.device === state.device)
		state.usage = { ...structuredClone(current.report), tracked: state.usage.tracked };
}
// 仅保存本机累计；下次同步取代对方整份报告，绝不累加重传的文件。
export function activateUsage(
	code: string,
	state: { enabled: boolean; device: string; excluded: string[]; usage: Report },
) {
	if (!state.enabled) {
		snapshotUsage(state);
		current = undefined;
		return;
	}
	const path = devicePath();
	if (!current || root !== path || current.device !== state.device) {
		root = path;
		current = {
			key: derive(code, "usage"),
			device: state.device,
			excluded: state.excluded,
			report: structuredClone(state.usage),
		};
	}
	current.excluded = state.excluded;
	snapshotUsage(state);
}
export function fingerprint(key: Buffer, token: string) {
	return createHmac("sha256", key).update(token).digest("hex");
}

export function startRequest(provider: string, token: string, kind: Row["category"], quantity = 0) {
	const meter = current;
	if (!meter || meter.excluded.includes(provider) || devicePath() !== root) return;
	const id = fingerprint(meter.key, token);
	const date = new Date().toISOString().slice(0, 10);
	let entry = meter.report.rows.find((r) => r.date === date && r.category === kind && r.fingerprint === id);
	if (!entry) {
		entry = {
			fingerprint: id,
			date,
			category: kind,
			requests: 0,
			success: 0,
			failure: 0,
			input: 0,
			missingInput: false,
			missingOutput: false,
			output: 0,
			seconds: 0,
			characters: 0,
		};
		meter.report.rows.push(entry);
	}
	const tally = entry;
	tally.requests++;
	if (kind === "recognition") tally.seconds += quantity;
	if (kind === "speech") tally.characters += quantity;
	meter.report.asOf = Date.now();
	return (ok: boolean, input?: number, output?: number) => {
		if (ok) tally.success++;
		else tally.failure++;
		if (kind === "text" || kind === "test") {
			if (input !== undefined && Number.isSafeInteger(input) && input >= 0) tally.input += input;
			else tally.missingInput = true;
			if (output !== undefined && Number.isSafeInteger(output) && output >= 0) tally.output += output;
			else tally.missingOutput = true;
		}
		meter.report.asOf = Date.now();
	};
}
function combine(a: Row, b: Row) {
	return {
		...a,
		requests: a.requests + b.requests,
		success: a.success + b.success,
		failure: a.failure + b.failure,
		seconds: a.seconds + b.seconds,
		characters: a.characters + b.characters,
		input: a.input + b.input,
		output: a.output + b.output,
		missingInput: a.missingInput || b.missingInput,
		missingOutput: a.missingOutput || b.missingOutput,
	};
}
// 日期细分只留在本机。远端只需按密钥与用途的累计量，避免文件随日期无限增长。
export function cumulative(usage: Report) {
	const rows = new Map<string, Row>();
	for (const item of usage.rows) {
		const name = item.fingerprint + item.category;
		const prior = rows.get(name);
		rows.set(name, prior ? combine(prior, item) : item);
	}
	return { ...usage, rows: [...rows.values()] };
}
function summarize(rows: Row[], id: string, tracked: boolean) {
	const matches = rows.filter((r) => r.fingerprint === id);
	if (!matches.length && !tracked) return null;
	const sum = matches.reduce(combine, {
		fingerprint: id,
		category: "text",
		date: "",
		requests: 0,
		success: 0,
		failure: 0,
		input: 0,
		output: 0,
		seconds: 0,
		characters: 0,
		missingInput: false,
		missingOutput: false,
	});
	return {
		requests: sum.requests,
		success: sum.success,
		failure: sum.failure,
		seconds: sum.seconds,
		characters: sum.characters,
		input: sum.input,
		output: sum.output,
		missingInput: sum.missingInput,
		missingOutput: sum.missingOutput,
	};
}
export function usageView(own: Report, peer: Report | undefined, names: Map<string, string[]>) {
	const ids = new Set([
		...names.keys(),
		...own.rows.map((r) => r.fingerprint),
		...(peer?.rows.map((r) => r.fingerprint) ?? []),
	]);
	return {
		started: own.started,
		peerSince: peer?.started,
		peerAsOf: peer?.asOf,
		keys: [...ids].map((id) => {
			const local = summarize(own.rows, id, own.tracked.includes(id)),
				remote = peer ? summarize(peer.rows, id, peer.tracked.includes(id)) : null;
			return {
				label: names.get(id)?.join("、") ?? "历史密钥",
				shortId: id.slice(0, 8),
				local,
				remote,
				total: local && remote ? summarize([...own.rows, ...(peer?.rows ?? [])], id, true) : null,
			};
		}),
	};
}
