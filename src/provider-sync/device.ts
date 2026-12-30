import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { AsyncEntry } from "@napi-rs/keyring";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { codeSchema, digest, open, repair, SyncError, seal, slotSchema, upgrade } from "./envelope";
import { devicePath, modelOverrides } from "./preferences";
import { localItems } from "./projection";
import { aliasSchema } from "./relay";
import { report } from "./usage";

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
	applying: z.strictObject({ revision: z.string(), items: localItems }).optional(),
	published: checkpoint.optional(),
	prepared: checkpoint.optional(),
	peer: checkpoint.optional(),
	usage: report,
	peerUsage: report.optional(),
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
			usage: { started: Date.now(), asOf: Date.now(), rows: [], tracked: [] },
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

// 只串行化本机文件与钥匙串的短事务，状态查询不等待网络。
function localCommit<T>(work: () => Promise<T>) {
	return lockedFileSystem.withLock({ path: `${devicePath()}.commit` }, work);
}
export function loadDevice() {
	return localCommit(readDevice);
}
async function readDevice(): Promise<Device | null> {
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
		if (!state.success || !isDeepStrictEqual(state.data, result.body)) throw new SyncError(upgrade);
		return { code, state: state.data };
	} catch (e) {
		throw e instanceof SyncError ? e : new SyncError(repair);
	}
}

/** 钥匙串中的独立摘要先推进。两次写入之间崩溃会要求重新配对，不会从旧序号继续。 */
export function saveDevice(device: Device) {
	return localCommit(() => commitDevice(device));
}
async function commitDevice({ code, state }: Device) {
	const { device, slot, sequence, models, enabled } = state;
	const sealed = seal(code, { kind: "local", version: 1, slot, device, sequence }, localSchema.parse(state));
	const file = JSON.stringify({ version: 1, models, enabled, sealed: sealed.toString("base64") });
	const value = JSON.stringify({ code, hash: digest(file) });
	const vault = entry();
	const previous = await vault.getPassword();
	await vault.setPassword(value);
	if ((await vault.getPassword()) !== value) throw new SyncError(repair);
	try {
		await lockedFileSystem.writeTextFileAtomic(devicePath(), file, { lock: null, fileMode: 0o600, durable: true });
	} catch (error) {
		// 只有旧文件仍原封不动时才撤回此次摘要。无法确认或进程中断仍按回退处理。
		const remaining = await readSidecar();
		if (previous && remaining !== null && anchor.parse(JSON.parse(previous)).hash === digest(remaining))
			await vault.setPassword(previous);
		else if (!previous && remaining === null) await vault.deletePassword();
		throw error;
	}
}

// 占位前只记候选设备和本次密文摘要，不写配对码或对方数据。重试时仍须本人输入配对码。
function claimEntry() {
	return new AsyncEntry("cline-kanban-provider-claim", digest(devicePath()));
}
export async function claim(device: Device, action: "prepare" | "recover" | "clear") {
	const vault = claimEntry();
	if (action === "clear") {
		await vault.deletePassword().catch(() => undefined);
		return;
	}
	const group = digest(device.code);
	if (action === "prepare") {
		await vault.setPassword(JSON.stringify({ group, point: device.state.prepared }));
		return;
	}
	const text = await vault.getPassword();
	if (!text) return;
	const saved = z.strictObject({ group: z.string(), point: checkpoint }).parse(JSON.parse(text));
	if (saved.group !== group) return;
	device.state.device = saved.point.device;
	device.state.sequence = saved.point.sequence;
	device.state.prepared = saved.point;
}
