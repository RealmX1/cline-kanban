import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AsyncEntry } from "@napi-rs/keyring";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { codeSchema, digest, open, repair, SyncError, seal, slotSchema, upgrade } from "./envelope";
import { devicePath, modelOverrides } from "./preferences";
import { localItems } from "./projection";
import { aliasSchema } from "./relay";

const checkpoint = z.strictObject({ device: z.uuid(), sequence: z.int().positive(), hash: z.string() });
const localSchema = z.strictObject({
	slot: slotSchema,
	device: z.uuid(),
	sequence: z.int().nonnegative(),
	alias: aliasSchema,
	enabled: z.boolean(),
	excluded: z.array(z.string()),
	models: modelOverrides,
	items: localItems,
	published: checkpoint.optional(),
	prepared: checkpoint.optional(),
	peer: checkpoint.optional(),
	started: z.int(),
	lastSync: z.int().optional(),
	lastUpload: z.int().optional(),
});
export type State = z.infer<typeof localSchema>;
export type Device = { code: string; state: State };

export function newDevice(code: string, alias: string, excluded: string[], joining: boolean): Device {
	return {
		code,
		state: localSchema.parse({
			alias,
			excluded,
			slot: joining ? "b" : "a",
			device: randomUUID(),
			sequence: 0,
			enabled: true,
			models: {},
			items: [],
			started: Date.now(),
		}),
	};
}
const anchor = z.strictObject({ code: codeSchema, hash: z.string() });
const fileSchema = z.strictObject({
	version: z.literal(1),
	models: modelOverrides,
	enabled: z.boolean(),
	sealed: z.string(),
});
function entry() {
	return new AsyncEntry("cline-kanban-provider-sync", digest(devicePath()));
}

async function readSidecar() {
	try {
		return await readFile(devicePath(), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new SyncError(repair);
	}
}

export async function configured() {
	const file = await readSidecar();
	if (file === null) return false;
	try {
		return fileSchema.parse(JSON.parse(file)).enabled;
	} catch {
		throw new SyncError(upgrade);
	}
}

export async function loadDevice(): Promise<Device | null> {
	const file = await readSidecar();
	const raw = await entry().getPassword();
	if (file === null && !raw) return null;
	if (file === null || !raw) throw new SyncError(repair);
	try {
		const { code, hash } = anchor.parse(JSON.parse(raw));
		const parsed = JSON.parse(file);
		if (parsed?.version !== 1) throw new SyncError(upgrade);
		if (digest(file) !== hash) throw new SyncError(repair);
		const { sealed } = fileSchema.parse(parsed);
		const result = open(code, Buffer.from(sealed, "base64"), "local");
		const state = localSchema.safeParse(result.body);
		if (!state.success) throw new SyncError(upgrade);
		return { code, state: state.data };
	} catch (e) {
		throw e instanceof SyncError ? e : new SyncError(repair);
	}
}

/** 钥匙串中的独立摘要先推进。两次写入之间崩溃会要求重新配对，不会从旧序号继续。 */
export async function saveDevice({ code, state }: Device) {
	const { device, slot, sequence, models, enabled } = state;
	const sealed = seal(code, { kind: "local", version: 1, slot, device, sequence }, localSchema.parse(state));
	const file = JSON.stringify({ version: 1, models, enabled, sealed: sealed.toString("base64") });
	const value = JSON.stringify({ code, hash: digest(file) });
	await entry().setPassword(value);
	if ((await entry().getPassword()) !== value) throw new SyncError(repair);
	await lockedFileSystem.writeTextFileAtomic(devicePath(), file, { lock: null, fileMode: 0o600, durable: true });
}
