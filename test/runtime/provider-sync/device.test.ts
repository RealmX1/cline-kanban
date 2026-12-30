import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	getNotificationIntelligenceSettings,
	resolveKanbanProviderAccess,
	saveKanbanModelProviderProfile,
	settingsPath,
} from "../../../src/model-provider-access/kanban-model-provider-settings";
import { loadDevice } from "../../../src/provider-sync/device";
import { open, relayName, seal } from "../../../src/provider-sync/envelope";
import { devicePath } from "../../../src/provider-sync/preferences";
import type { Relay } from "../../../src/provider-sync/relay";
import { ProviderSync } from "../../../src/provider-sync/service";
import { startRequest } from "../../../src/provider-sync/usage";
import { createTempDir } from "../../utilities/temp-dir";

const store = vi.hoisted(() => new Map<string, string>());
vi.mock("@napi-rs/keyring", () => ({
	AsyncEntry: class {
		constructor(
			private service: string,
			private account: string,
		) {}
		get id() {
			return this.service + this.account;
		}
		async setPassword(value: string) {
			store.set(this.id, value);
		}
		async getPassword() {
			return store.get(this.id);
		}
		async deletePassword() {
			return store.delete(this.id);
		}
	},
}));

const files = new Map<string, Buffer>();
const relay: Relay = {
	async get(name) {
		return files.get(name) ?? null;
	},
	async put(name, data, first) {
		if (first && files.has(name)) throw new Error();
		files.set(name, data);
	},
};
let dirs: ReturnType<typeof createTempDir>[];
function machine(which: number, transport = relay) {
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", dirs[which].path);
	return new ProviderSync(() => transport);
}
beforeEach(() => {
	dirs = [0, 1, 2].map(() => createTempDir("sync-machine"));
	machine(0);
});
afterEach(() => {
	for (const dir of dirs) dir.cleanup();
	store.clear();
	files.clear();
	vi.unstubAllEnvs();
});
const profile = {
	modelProviderId: "example",
	displayName: "Example",
	providerProtocol: "openai_compatible",
	credentialSource: "system_credential_store",
	baseUrl: "https://example.invalid",
	defaultModelId: "shared",
} as const;
const options = { alias: "kanban-config", excluded: [] };
const sync = { action: "sync" } as const;
async function pair() {
	const first = await machine(0).act({ action: "create", ...options });
	expect(first.error).toBeUndefined();
	const code = first.pairingCode ?? "";
	const second = await machine(1).act({ action: "join", code, ...options });
	expect(second.error).toBeUndefined();
	return code;
}
it("认证绑定类型、设备、序号及版本，拒绝调包、篡改和截断", () => {
	const code = randomBytes(32).toString("base64url");
	const header = { kind: "data", version: 1, slot: "a", device: randomUUID(), sequence: 4 } as const;
	const bytes = seal(code, header, {});
	for (const change of ["slot", "sequence", "version", "device"]) {
		const altered = Buffer.from(bytes);
		const pos = bytes.indexOf(`"${change}":`) + change.length + 3;
		altered[pos + (typeof header[change as keyof typeof header] === "string" ? 1 : 0)] ^= 1;
		expect(() => open(code, altered, "data")).toThrow();
	}
	expect(() => open(code, bytes, "local")).toThrow();
	expect(() => open(code, bytes, "data", "b")).toThrow();
	expect(() => open(code, bytes.subarray(0, -1), "data")).toThrow();
});
it("两机同步和回执收敛，第三台无权导入、改写或占位", async () => {
	const key = randomUUID();
	await saveKanbanModelProviderProfile({
		revision: (await getNotificationIntelligenceSettings()).revision,
		profile,
		apiKey: key,
	});
	const code = await pair();
	expect((await resolveKanbanProviderAccess("example"))?.apiKey === key).toBe(true);
	expect((await readFile(settingsPath(), "utf8")).includes(key)).toBe(false);
	const side = await readFile(devicePath(), "utf8");
	expect(side.includes(key) || side.includes(code)).toBe(false);
	expect((await machine(0).act(sync)).error).toBeUndefined();
	expect((await loadDevice())?.state.items.some((item) => item.pending)).toBe(false);
	const before = new Map(files);
	expect((await machine(2).act({ action: "join", code, ...options })).error).toContain("第三台");
	expect(
		files.size === 2 &&
			[...files].every(([name, data]) => !data.includes(key) && data.equals(before.get(name) ?? Buffer.alloc(0))),
	).toBe(true);
	expect((await loadDevice()) === null).toBe(true);
});
it("旁文件丢失、旧备份还原和新格式一律拒写", async () => {
	await pair();
	const path = devicePath();
	const old = await readFile(path);
	await machine(1).act(sync);
	const before = new Map(files);
	await writeFile(path, old);
	expect((await machine(1).act(sync)).error).toContain("重新配对");
	await writeFile(path, JSON.stringify({ version: 2 }));
	expect((await machine(1).act(sync)).error).toContain("升级");
	await rm(path);
	expect((await machine(1).act(sync)).error).toContain("重新配对");
	expect([...files].every(([name, data]) => data === before.get(name))).toBe(true);
});
it("对方回放、断线及密文截断均保留当前配置", async () => {
	const code = await pair();
	const file = relayName(code, "a");
	const old = files.get(file);
	const key = randomUUID();
	machine(0);
	await saveKanbanModelProviderProfile({
		revision: (await getNotificationIntelligenceSettings()).revision,
		profile,
		apiKey: key,
	});
	await machine(0).act(sync);
	await machine(1).act(sync);
	if (!old) throw new Error("缺首发文件");
	files.set(file, old);
	expect((await machine(1).act(sync)).error).toContain("回退");
	files.set(file, old.subarray(0, 100));
	expect((await machine(1).act(sync)).error).toContain("不完整");
	files.delete(file);
	expect((await machine(1).act(sync)).error).toContain("未找到");
	expect((await resolveKanbanProviderAccess("example"))?.apiKey === key).toBe(true);
});
it("并发换钥，重启后选择一次即可，两台收敛且不再反复回传", async () => {
	await pair();
	const keys = [randomUUID(), randomUUID()];
	for (const side of [0, 1]) {
		machine(side);
		await saveKanbanModelProviderProfile({
			revision: (await getNotificationIntelligenceSettings()).revision,
			profile,
			apiKey: keys[side],
		});
	}
	await machine(0).act(sync);
	const b = await machine(1).act(sync);
	expect(b.conflicts).toHaveLength(1);
	const a = await machine(0).act(sync);
	expect(a.conflicts).toHaveLength(1);
	const { id, candidate } = a.conflicts[0];
	expect((await machine(0).act({ action: "resolve", id, candidate, side: "peer" })).error).toBeUndefined();
	for (let i = 0; i < 4; i++) {
		const result = await machine(i % 2).act(sync);
		expect(result.conflicts.length).toBe(0);
		expect((await resolveKanbanProviderAccess("example"))?.apiKey === keys[1]).toBe(true);
	}
	const before = new Map(files);
	for (const side of [0, 1]) await machine(side).act(sync);
	expect([...files].every(([name, data]) => data === before.get(name))).toBe(true);
});
it("远端改名成功但本机未确认就中断，重启从待确认密文恢复", async () => {
	await pair();
	await saveKanbanModelProviderProfile({
		revision: (await getNotificationIntelligenceSettings()).revision,
		profile,
		apiKey: randomUUID(),
	});
	const broken = machine(1, {
		...relay,
		async put(...args) {
			await relay.put(...args);
			throw new Error("interrupted");
		},
	});
	expect((await broken.act(sync)).error).toBeTruthy();
	expect(!!(await loadDevice())?.state.prepared).toBe(true);
	expect((await machine(1).act(sync)).error).toBeUndefined();
	expect(!!(await loadDevice())?.state.prepared).toBe(false);
});

it("旧表单不能把刚同步的凭据引用或地址覆盖掉", async () => {
	const before = await getNotificationIntelligenceSettings();
	await pair();
	machine(0);
	await saveKanbanModelProviderProfile({ profile, apiKey: randomUUID(), revision: before.revision });
	await machine(0).act(sync);
	await machine(1).act(sync);
	await expect(saveKanbanModelProviderProfile({ profile, revision: before.revision })).rejects.toThrow("配置已更新");
});

it("第二台排他占位后中断也能从钥匙串锚定的配对身份恢复", async () => {
	const a = await machine(0).act({ action: "create", ...options });
	const b = machine(1, {
		...relay,
		async put(...args) {
			await relay.put(...args);
			throw new Error("interrupted");
		},
	});
	const result = await b.act({ action: "join", ...options, code: a.pairingCode ?? "" });
	expect(result.paired).toBe(true);
	expect((await machine(1).act(sync)).error).toBeUndefined();
	expect(files.size).toBe(2);
});
it("已上报的零用量可相加，暂停与正常关闭均刷盘，禁用时不计", async () => {
	const key = randomUUID();
	await saveKanbanModelProviderProfile({ profile, apiKey: key });
	await pair();
	const a = machine(0);
	await a.act(sync);
	startRequest("example", key, "text")?.(true, 1, 2);
	expect((await a.status()).usage?.keys[0].total?.requests).toBe(1);
	await a.act({ action: "enabled", enabled: false });
	startRequest("example", key, "text")?.(true, 1, 2);
	expect((await loadDevice())?.state.usage.rows[0].requests).toBe(1);
	await a.act({ action: "enabled", enabled: true });
	startRequest("example", key, "text")?.(true, 1, 2);
	await a.stop();
	expect((await loadDevice())?.state.usage.rows[0].requests).toBe(2);
});
it("已配对设备的并发操作不显示成未配对；中转机丢文件不归咎于本机", async () => {
	const code = await pair();
	const busy = machine(0);
	const first = busy.act(sync);
	const result = await busy.act(sync);
	expect(result.paired).toBe(true);
	expect(result.error).toContain("正在同步");
	await first;
	files.delete(relayName(code, "a"));
	expect((await busy.act(sync)).error).toContain("中转机上");
});
it("导入朗读绑定不启用付费朗读，切换为仅本机清除本机模型覆盖", async () => {
	await writeFile(
		settingsPath(),
		JSON.stringify({
			settings: {
				speechProvider: "deepinfra",
				notificationSpeechBinding: { modelProviderId: "example", modelId: "hexgrad/Kokoro-82M" },
			},
			profiles: [{ ...profile, providerProtocol: "deepinfra" }],
		}),
	);
	await pair();
	const snapshot = await getNotificationIntelligenceSettings();
	expect(snapshot.settings.speechProvider).toBe("browser");
	expect(snapshot.settings.notificationSpeechBinding?.modelProviderId).toBe("example");
	const status = await machine(1).act({
		action: "options",
		...options,
		excluded: ["example"],
		models: { example: "override" },
	});
	expect(status.models.example).toBeUndefined();
});
it("并发加入者抢占失败不保存对端数据，也不覆盖本机旧配对", async () => {
	const code = await pair();
	const occupiedSlot = relayName(code, "b");
	let first = true;
	const raced = machine(2, {
		...relay,
		async get(name) {
			if (first && name === occupiedSlot) {
				first = false;
				return null;
			}
			return relay.get(name);
		},
	});
	const result = await raced.act({ action: "join", ...options, code });
	expect(result.error).toContain("第三台");
	expect(result.paired).toBe(false);
	expect((await loadDevice()) === null).toBe(true);
});
it("首发只返回 Failure 时回读占位者身份，拒绝第三台并保留胜者文件", async () => {
	const code = await pair();
	const name = relayName(code, "b");
	const winner = files.get(name);
	let failed = false;
	let readBack = false;
	const third = machine(2, {
		async get(path) {
			if (path !== name) return relay.get(path);
			if (!failed) return null;
			readBack = true;
			return relay.get(path);
		},
		async put(path, _data, first) {
			failed = path === name && first;
			throw new Error("Failure");
		},
	});
	const result = await third.act({ action: "join", ...options, code });
	expect(readBack).toBe(true);
	expect(result.error).toContain("第三台");
	expect(result.paired).toBe(false);
	expect(files.get(name) === winner).toBe(true);
});
it("第二台抢占完成后无法回读，重新输入原配对码仍能续接", async () => {
	const a = await machine(0).act({ action: "create", ...options });
	let offline = false;
	const b = machine(1, {
		async put(...args) {
			await relay.put(...args);
			offline = true;
		},
		async get(name) {
			if (offline) throw new Error("offline");
			return relay.get(name);
		},
	});
	const action = { action: "join", ...options, code: a.pairingCode ?? "" } as const;
	expect((await b.act(action)).paired).toBe(false);
	expect((await machine(1).act(action)).error).toBeUndefined();
});
it("新档案按保存时的最终 ID 登记仅本机，地址和密钥都不进入共享", async () => {
	await pair();
	const b = machine(1);
	await b.keepLocal(profile.modelProviderId);
	await saveKanbanModelProviderProfile({
		profile,
		revision: (await getNotificationIntelligenceSettings()).revision,
		apiKey: randomUUID(),
	});
	expect((await b.act(sync)).error).toBeUndefined();
	await machine(0).act(sync);
	expect(
		(await getNotificationIntelligenceSettings()).providers.some(
			(p) => p.modelProviderId === profile.modelProviderId,
		),
	).toBe(false);
});
it("旧管理页面不能清除新档案的本机范围", async () => {
	await pair();
	const device = machine(1);
	const scope = (await device.status()).scope;
	await device.keepLocal("new-profile");
	const result = await device.act({ action: "options", ...options, scope, models: {} });
	expect(result.error).toContain("范围已变化");
	expect(result.excluded).toContain("new-profile");
});
