import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	resolveAuxiliaryAiBinding,
	resolveKanbanProviderAccess,
	saveKanbanModelProviderProfile,
	settingsPath,
} from "../../../src/model-provider-access/kanban-model-provider-settings";
import { devicePath } from "../../../src/provider-sync/preferences";
import { reconcile } from "../../../src/provider-sync/projection";
import { createTempDir } from "../../utilities/temp-dir";

const vault = vi.hoisted(() => new Map<string, string>());
vi.mock("@napi-rs/keyring", () => ({
	AsyncEntry: class {
		constructor(
			_service: string,
			private ref: string,
		) {}
		async getPassword() {
			return vault.get(this.ref);
		}
		async setPassword(value: string) {
			vault.set(this.ref, value);
		}
		async deletePassword() {
			return vault.delete(this.ref);
		}
	},
}));
let storage: ReturnType<typeof createTempDir>;
beforeEach(() => {
	storage = createTempDir("provider-sync");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", storage.path);
});
afterEach(() => {
	vi.unstubAllEnvs();
	storage.cleanup();
	vault.clear();
});
const profile = {
	modelProviderId: "example",
	displayName: "Example",
	providerProtocol: "openai_compatible",
	credentialSource: "system_credential_store",
	baseUrl: "https://example.invalid",
	defaultModelId: "shared",
} as const;
it("密钥只进钥匙串，缺失凭据不能表示删除，导入不回写本机覆盖", async () => {
	const secret = randomUUID();
	await saveKanbanModelProviderProfile({ profile, apiKey: secret });
	const initial = await reconcile([], [], []);
	expect(initial.length).toBeGreaterThan(1);
	await writeFile(devicePath(), JSON.stringify({ version: 1, models: { example: "local" } }));
	const next = randomUUID();
	await writeFile(settingsPath(), "{}");
	const result = await reconcile(
		[],
		initial.map((item) =>
			item.value.kind === "connection" ? { ...item, value: { ...item.value, key: next } } : item,
		),
		[],
	);
	expect((await resolveKanbanProviderAccess("example"))?.apiKey === next).toBe(true);
	expect((await readFile(settingsPath(), "utf8")).includes(next)).toBe(false);
	expect(
		(await resolveAuxiliaryAiBinding({ modelProviderId: "example", modelId: "route", reasoning: "kanban_default" }))
			?.credential.modelId,
	).toBe("local");
	expect((await reconcile(result, [], [])).every((item) => !item.pending)).toBe(true);
	vault.clear();
	await expect(reconcile(result, [], [])).rejects.toThrow("无法读取");
});
it("本机和环境档案即使有旧引用也不读取、不导出", async () => {
	await saveKanbanModelProviderProfile({ profile, apiKey: randomUUID() });
	vault.clear();
	expect(await reconcile([], [], ["example"])).toHaveLength(0);
	await saveKanbanModelProviderProfile({ profile: { ...profile, credentialSource: "environment" } });
	expect(await reconcile([], [], [])).toHaveLength(0);
});
