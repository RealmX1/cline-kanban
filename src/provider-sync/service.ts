import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { configured, type Device, loadDevice, newDevice, saveDevice } from "./device";
import { codeSchema, digest, occupied, open, relayName, repair, SyncError, seal, upgrade } from "./envelope";
import { choose } from "./merge";
import { devicePath, modelOverrides } from "./preferences";
import { field, itemSchema, reconcile } from "./projection";
import { aliasSchema, limit, type Relay, sftp } from "./relay";

const bundle = z.strictObject({ partner: z.uuid().optional(), items: z.array(itemSchema) });
function bundleOf(device: Device) {
	return bundle.parse({
		...(device.state.peer && { partner: device.state.peer.device }),
		items: device.state.items.map(({ conflict: _, ...item }) => item),
	});
}
function decode(device: Device, bytes: Buffer, own: boolean) {
	const { code, state } = device;
	const slot = own ? state.slot : state.slot === "a" ? "b" : "a";
	const { header, body } = open(code, bytes, "data", slot);
	const saved = own ? state.published : state.peer;
	const point = { device: header.device, sequence: header.sequence, hash: digest(bytes) };
	if ((own && header.device !== state.device) || (saved && saved.device !== header.device))
		throw new SyncError(occupied);
	if (
		header.sequence <= 0 ||
		(saved && (header.sequence < saved.sequence || (header.sequence === saved.sequence && point.hash !== saved.hash)))
	)
		throw new SyncError("中转文件序号回退或同序号内容不一致，已暂停写入");
	const parsed = bundle.safeParse(body);
	if (!parsed.success) throw new SyncError(upgrade);
	if (!own && parsed.data.partner && parsed.data.partner !== state.device) throw new SyncError(occupied);
	return { point, data: parsed.data };
}

async function publish(device: Device, relay: Relay) {
	const { code, state } = device;
	const { slot, device: id } = state;
	const name = relayName(code, slot);
	state.sequence++;
	const bytes = seal(code, { kind: "data", version: 1, slot, device: id, sequence: state.sequence }, bundleOf(device));
	if (bytes.length > limit) throw new SyncError("配置及用量超出同步文件限制");
	state.prepared = { device: id, sequence: state.sequence, hash: digest(bytes) };
	if (state.slot === "a" || state.published) await saveDevice(device);
	try {
		await relay.put(name, bytes, !state.published);
		if (!state.published && state.slot === "b") await saveDevice(device);
	} catch (error) {
		if (!state.published) {
			const existing = await relay.get(name);
			if (existing) decode(device, existing, true);
		}
		throw error;
	}
	const after = await relay.get(name);
	if (!after?.equals(bytes)) throw new SyncError("上传后回读失败，保留本机配置");
	state.published = state.prepared;
	state.prepared = undefined;
	state.lastUpload = Date.now();
	await saveDevice(device);
}

async function exchange(device: Device, relay: Relay) {
	const { state, code } = device;
	const other = state.slot === "a" ? "b" : "a";
	const [own, peer] = await Promise.all([relay.get(relayName(code, state.slot)), relay.get(relayName(code, other))]);
	const current = own ? decode(device, own, true) : null;
	if (current && current.point.hash === state.prepared?.hash) {
		state.published = current.point;
		state.prepared = undefined;
		state.lastUpload = Date.now();
	}
	if ((current?.point.hash ?? null) !== (state.published?.hash ?? null)) throw new SyncError(repair);
	if (!peer && (state.peer || state.slot === "b")) throw new SyncError("未找到另一台的文件，请核对配对码和首次上传");
	const incoming = peer ? decode(device, peer, false) : null;
	if (incoming) state.peer = incoming.point;
	// 在第二台导入任何密钥前，先排他占用自己的位置。另一候选者不能覆盖或导入。
	if (!current && state.slot === "b") await publish(device, relay);
	state.items = await reconcile(state.items, incoming?.data.items ?? [], state.excluded);
	if (!current || !isDeepStrictEqual(current.data, bundleOf(device))) await publish(device, relay);
	state.lastSync = Date.now();
	await saveDevice(device);
}

const pairing = { alias: aliasSchema, excluded: z.array(z.string().max(80)).max(200) };
export const actionSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("create"), ...pairing }),
	z.strictObject({ action: z.literal("join"), ...pairing, code: z.string() }),
	z.strictObject({ action: z.literal("sync") }),
	z.strictObject({ action: z.literal("enabled"), enabled: z.boolean() }),
	z.strictObject({ action: z.literal("options"), ...pairing, models: modelOverrides }),
	z.strictObject({ action: z.literal("resolve"), id: z.uuid(), candidate: z.uuid(), side: z.enum(["local", "peer"]) }),
]);

export function describe(device: Device | null, error?: string) {
	const state = device?.state;
	return {
		paired: Boolean(state),
		enabled: state?.enabled ?? false,
		error,
		models: state?.models ?? {},
		excluded: state?.excluded ?? [],
		alias: state?.alias ?? "kanban-config",
		lastSync: state?.lastSync,
		lastUpload: state?.lastUpload,
		peer: !!state?.peer,
		conflicts:
			state?.items.flatMap(({ value, conflict, id }) =>
				conflict ? [{ id, candidate: conflict.id, field: field(value) }] : [],
			) ?? [],
	};
}
export function safeMessage(error: unknown) {
	return error instanceof SyncError ? error.message : "本机存储或钥匙串不可用，已保留本机配置";
}
export class ProviderSync {
	private error?: string;
	private controller = new AbortController();
	private timer?: NodeJS.Timeout;
	private running?: Promise<void>;
	private failures = 0;
	private again = false;

	constructor(private readonly transport: (alias: string, signal: AbortSignal) => Relay = sftp) {}
	async status() {
		try {
			return describe(await loadDevice(), this.error);
		} catch (e) {
			return describe(null, safeMessage(e));
		}
	}
	async act(input: z.infer<typeof actionSchema>) {
		return lockedFileSystem
			.withLock({ path: devicePath(), retries: 0 }, async () => {
				let device: Device | null = null;
				let pairingCode: string | undefined;
				try {
					if (input.action === "create" || input.action === "join") {
						const joining = input.action === "join";
						const code = joining ? input.code.trim() : randomBytes(32).toString("base64url");
						if (!codeSchema.safeParse(code).success) throw new SyncError("配对码格式不正确");
						const old = await loadDevice().catch((e) => {
							if (e instanceof SyncError && e.message === repair) return null;
							throw e;
						});
						if (old?.code === code) throw new SyncError("请使用新配对码，不要重复加入");
						device = newDevice(code, input.alias, input.excluded, joining);
						device.state.models = old?.state.models ?? {};
						if (!joining) {
							await saveDevice(device);
							pairingCode = code;
						}
					} else {
						device = await loadDevice();
						if (!device) throw new SyncError("请先配对");
						const { state } = device;
						if (input.action === "enabled") state.enabled = input.enabled;
						if (input.action === "options") {
							state.alias = input.alias;
							state.excluded = input.excluded;
							state.models = input.models;
						}
						if (input.action === "resolve") {
							state.items = await reconcile(state.items, [], state.excluded, (cells) => {
								const item = [...cells.values()].find((cell) => cell.id === input.id);
								if (!item || item.conflict?.id !== input.candidate)
									throw new SyncError("冲突已变化，请刷新后选择");
								cells.set(field(item.value), choose(item, input.candidate, input.side));
							});
						}
						if (input.action !== "sync") await saveDevice(device);
					}
					if (device.state.enabled) {
						const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(45000)]);
						await exchange(device, this.transport(device.state.alias, signal));
					}
					this.error = undefined;
				} catch (e) {
					this.error = safeMessage(e);
					device = await loadDevice().catch(() => null);
				}
				return { ...describe(device, this.error), pairingCode };
			})
			.catch(() => ({ ...describe(null, "正在同步，请稍后重试"), pairingCode: undefined }));
	}
	private schedule(delay: number) {
		clearTimeout(this.timer);
		if (this.controller.signal.aborted) return;
		this.timer = setTimeout(() => {
			this.again = false;
			this.running = this.tick().finally(() => {
				this.running = undefined;
				if (this.timer)
					this.schedule(
						this.again ? 2000 : this.failures ? Math.min(900000, 15000 * 2 ** (this.failures - 1)) : 60000,
					);
			});
		}, delay);
		this.timer.unref();
	}
	private async tick() {
		try {
			if (!(await configured())) return;
			const result = await this.act({ action: "sync" });
			this.failures = result.error ? this.failures + 1 : 0;
		} catch (e) {
			this.error = safeMessage(e);
			this.failures++;
		}
	}
	start() {
		if (!process.env.VITEST && process.env.NODE_ENV !== "development") this.schedule(1000);
	}
	changed() {
		if (this.running) this.again = true;
		else if (this.timer) this.schedule(2000);
	}
	stop() {
		this.controller.abort();
		clearTimeout(this.timer);
		return this.running;
	}
}
export const providerSync = new ProviderSync();
