import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import {
	readNotificationIntelligenceSettings,
	readPersistedSettings,
} from "../model-provider-access/kanban-model-provider-settings";
import { validateNotificationSpeechConfiguration } from "../notifications/notification-speech-provider-catalog";
import { claim, configured, type Device, loadDevice, newDevice, saveDevice } from "./device";
import { codeSchema, derive, digest, occupied, open, relayName, repair, SyncError, seal, upgrade } from "./envelope";
import { choose } from "./merge";
import { devicePath, modelOverrides } from "./preferences";
import { field, itemSchema, projectionRevision, reconcile } from "./projection";
import { aliasSchema, limit, type Relay, sftp } from "./relay";
import { activateUsage, cumulative, fingerprint, report, snapshotUsage, usageView } from "./usage";

const bundle = z.strictObject({ usage: report, partner: z.uuid().optional(), items: z.array(itemSchema) });
function bundleOf(device: Device) {
	return bundle.parse({
		usage: cumulative(device.state.usage),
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
	if (!parsed.success || !isDeepStrictEqual(parsed.data, body)) throw new SyncError(upgrade);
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
	const joining = state.slot === "b" && !state.published;
	if (joining) await claim(device, "prepare");
	else await saveDevice(device);
	try {
		await relay.put(name, bytes, !state.published);
	} catch (error) {
		if (!joining) throw error;
		const existing = await relay.get(name);
		if (!existing) throw error;
		decode(device, existing, true);
		if (!existing.equals(bytes)) throw new SyncError(occupied);
	}
	const after = await relay.get(name);
	if (!after?.equals(bytes)) throw new SyncError("上传后回读失败，保留本机配置");
	state.published = state.prepared;
	state.prepared = undefined;
	state.lastUpload = Date.now();
	await saveDevice(device);
	if (joining) await claim(device, "clear");
}

function trackKeys(device: Device) {
	const { state, code } = device;
	const key = derive(code, "usage");
	const tracked = new Set(state.usage.tracked);
	for (const { value } of state.items)
		if (value.kind === "connection" && value.key) tracked.add(fingerprint(key, value.key));
	state.usage.tracked = [...tracked];
}
async function recover(device: Device | null) {
	const state = device?.state;
	if (!device || !state?.applying) return;
	if (projectionRevision(await readPersistedSettings(), state.excluded) === state.applying.revision) {
		state.items = state.applying.items;
		trackKeys(device);
	}
	state.applying = undefined;
}
async function applyItems(
	device: Device,
	remote: z.infer<typeof itemSchema>[],
	resolve?: Parameters<typeof reconcile>[3],
) {
	const { state } = device;
	state.items = await reconcile(state.items, remote, state.excluded, resolve, async (revision, items) => {
		state.applying = { revision, items };
		await saveDevice(device);
	});
	state.applying = undefined;
	trackKeys(device);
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
		await saveDevice(device);
		if (state.slot === "b") await claim(device, "clear");
	}
	if (!current && state.published) throw new SyncError("中转机上本机已发布的文件缺失，请先恢复文件");
	if ((current?.point.hash ?? null) !== (state.published?.hash ?? null)) throw new SyncError(repair);
	if (!peer && (state.peer || state.slot === "b")) throw new SyncError("未找到另一台的文件，请核对配对码和首次上传");
	const incoming = peer ? decode(device, peer, false) : null;
	if (incoming) {
		state.peer = incoming.point;
		state.peerUsage = incoming.data.usage;
	}
	// 在第二台导入任何密钥前，先排他占用自己的位置。另一候选者不能覆盖或导入。
	if (!current && state.slot === "b") await publish(device, relay);
	await applyItems(device, incoming?.data.items ?? []);
	if (!current || !isDeepStrictEqual(current.data, bundleOf(device))) await publish(device, relay);
	state.lastSync = Date.now();
	await saveDevice(device);
}

function scope(device: Device | null) {
	if (!device) return "unpaired";
	const { device: id, alias, excluded, models } = device.state;
	return digest(JSON.stringify([id, alias, excluded, models]));
}
function checkScope(device: Device | null, expected?: string) {
	if (expected !== undefined && expected !== scope(device)) throw new SyncError("共享范围已变化，请重新打开设置核对");
}
const pairing = { scope: z.string().optional(), alias: aliasSchema, excluded: z.array(z.string().max(80)).max(200) };
export const actionSchema = z.discriminatedUnion("action", [
	z.strictObject({ action: z.literal("create"), ...pairing }),
	z.strictObject({ action: z.literal("join"), ...pairing, code: z.string() }),
	z.strictObject({ action: z.literal("sync") }),
	z.strictObject({ action: z.literal("enabled"), enabled: z.boolean() }),
	z.strictObject({ action: z.literal("options"), ...pairing, models: modelOverrides }),
	z.strictObject({ action: z.literal("resolve"), id: z.uuid(), candidate: z.uuid(), side: z.enum(["local", "peer"]) }),
]);

function preview(v: z.infer<typeof itemSchema>["value"]) {
	switch (v.kind) {
		case "model":
			return v.model ?? "已清空";
		case "connection":
			return [
				v.profile.baseUrl ? new URL(v.profile.baseUrl).host : v.profile.providerProtocol,
				v.key ? "已设密钥" : "已清除密钥",
			].join(" · ");
		case "speech":
			return [v.provider, v.binding?.modelProviderId, v.binding?.modelId].filter(Boolean).join(" · ");
		case "route":
			return v.route
				? [v.route.preferred, v.route.fallback]
						.map((b) => (b ? [b.modelProviderId, b.modelId, b.reasoning].filter(Boolean).join(" / ") : "空"))
						.join(" → ")
				: "继承";
	}
}
export function describe(device: Device | null, error?: string) {
	const state = device?.state;
	const names = new Map<string, string[]>();
	if (state) snapshotUsage(state);
	if (device) {
		const key = derive(device.code, "usage");
		for (const { value: v } of device.state.items)
			if (v.kind === "connection" && v.key) {
				const id = fingerprint(key, v.key);
				names.set(id, [...(names.get(id) ?? []), v.profile.displayName]);
			}
	}
	return {
		usage: state ? usageView(state.usage, state.peerUsage, names) : undefined,
		pending: state?.items.filter((item) => item.pending).length ?? 0,
		scope: scope(device),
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
				conflict
					? [
							{
								id,
								candidate: conflict.id,
								field: field(value),
								local: preview(value),
								remote: preview(conflict.value),
							},
						]
					: [],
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
	private wakeTimer?: NodeJS.Timeout;
	private active?: Promise<void>;
	private running?: Promise<void>;
	private failures = 0;
	private again = false;

	constructor(private readonly transport: (alias: string, signal: AbortSignal) => Relay = sftp) {}
	async status() {
		try {
			const device = await loadDevice();
			await recover(device);
			let warning: string | undefined;
			if (device) {
				const settings = await readNotificationIntelligenceSettings();
				if (
					settings.speechMode === "summary" &&
					settings.speechProvider !== "browser" &&
					settings.notificationSpeechBinding
				) {
					const profile = (await readPersistedSettings()).profiles.find(
						(p) => p.modelProviderId === settings.notificationSpeechBinding?.modelProviderId,
					);
					try {
						validateNotificationSpeechConfiguration(settings, profile);
					} catch {
						warning = "云端朗读模型与本机音色或参数不匹配，请核对播报设置";
					}
				}
			}
			return describe(device, this.error ?? warning);
		} catch (e) {
			return describe(null, safeMessage(e));
		}
	}
	async act(input: z.infer<typeof actionSchema>) {
		if (this.active) return { ...(await this.status()), error: "正在同步，请稍后重试", pairingCode: undefined };
		let done = () => {};
		this.active = new Promise<void>((resolve) => {
			done = resolve;
		});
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
						checkScope(old, input.scope);
						if (old?.code === code) throw new SyncError("请使用新配对码，不要重复加入");
						device = newDevice(code, input.alias, input.excluded, joining);
						device.state.models = Object.fromEntries(
							Object.entries(old?.state.models ?? {}).filter(([id]) => !input.excluded.includes(id)),
						);
						if (joining) await claim(device, "recover");
						if (!joining) {
							await saveDevice(device);
							pairingCode = code;
						}
					} else {
						device = await loadDevice();
						if (!device) throw new SyncError("请先配对");
						const { state } = device;
						if (state.applying) {
							await recover(device);
							await saveDevice(device);
						}
						if (input.action !== "sync") snapshotUsage(state);
						if (input.action === "enabled") state.enabled = input.enabled;
						if (input.action === "options") {
							checkScope(device, input.scope);
							state.alias = input.alias;
							state.excluded = input.excluded;
							state.models = Object.fromEntries(
								Object.entries(input.models).filter(([id]) => !state.excluded.includes(id)),
							);
						}
						if (input.action === "resolve") {
							await applyItems(device, [], (cells) => {
								const item = [...cells.values()].find((cell) => cell.id === input.id);
								if (!item || item.conflict?.id !== input.candidate)
									throw new SyncError("冲突已变化，请刷新后选择");
								cells.set(field(item.value), choose(item, input.candidate, input.side));
							});
						}
						if (input.action !== "sync") await saveDevice(device);
					}
					if (input.action !== "join") {
						const previous = device.state.usage;
						activateUsage(device.code, device.state);
						if (!isDeepStrictEqual(previous, device.state.usage)) await saveDevice(device);
					}
					if (device.state.enabled) {
						const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(45000)]);
						await exchange(device, this.transport(device.state.alias, signal));
						activateUsage(device.code, device.state);
					}
					this.error = undefined;
					this.failures = 0;
					if (this.timer && !this.running) this.schedule(60000);
				} catch (e) {
					this.error = safeMessage(e);
					device = await loadDevice().catch(() => null);
				}
				return { ...describe(device, this.error), pairingCode };
			})
			.catch(async () => ({ ...(await this.status()), error: "正在同步，请稍后重试", pairingCode: undefined }))
			.finally(() => {
				done();
				this.active = undefined;
				if (this.again && this.timer && !this.running) this.schedule(2000);
			});
	}
	async keepLocal(id: string) {
		await lockedFileSystem.withLock({ path: devicePath(), retries: 0 }, async () => {
			const device = await loadDevice();
			if (!device) throw new SyncError("请重新打开设置核对共享状态");
			if (!device.state.excluded.includes(id)) device.state.excluded.push(id);
			delete device.state.models[id];
			await saveDevice(device);
			activateUsage(device.code, device.state);
		});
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
			if (this.active || !(await configured())) return;
			const result = await this.act({ action: "sync" });
			this.failures = result.error ? this.failures + 1 : 0;
		} catch (e) {
			this.error = safeMessage(e);
			this.failures++;
		}
	}
	start() {
		if (process.env.VITEST || process.env.NODE_ENV === "development") return;
		this.schedule(1000);
		let last = Date.now();
		this.wakeTimer = setInterval(() => {
			const now = Date.now();
			if (now - last > 45000) this.changed();
			last = now;
		}, 15000);
		this.wakeTimer.unref();
	}
	changed() {
		if (this.running || this.active) this.again = true;
		else if (this.timer) this.schedule(2000);
	}
	async stop() {
		clearInterval(this.wakeTimer);
		this.controller.abort();
		clearTimeout(this.timer);
		await Promise.all([this.running, this.active]);
		try {
			if (!(await configured())) return;
			await lockedFileSystem.withLock({ path: devicePath(), retries: 0 }, async () => {
				const device = await loadDevice();
				if (!device) return;
				const before = device.state.usage;
				snapshotUsage(device.state);
				if (!isDeepStrictEqual(before, device.state.usage)) await saveDevice(device);
			});
		} catch {
			/* 状态不可写时不阻塞关停。 */
		}
	}
}
export const providerSync = new ProviderSync();
