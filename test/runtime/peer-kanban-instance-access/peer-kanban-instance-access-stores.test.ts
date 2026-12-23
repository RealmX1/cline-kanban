import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	decodePeerKanbanInstancePairingCode,
	doesPeerKanbanInstanceAccessPermissionLevelSatisfy,
	encodePeerKanbanInstancePairingCode,
} from "../../../src/core/peer-kanban-instance-access-contract";
import {
	authenticatePeerKanbanInstanceAccessGrantByAccessToken,
	bindPeerKanbanInstanceAccessGrantToAccessorInstance,
	issuePeerKanbanInstanceAccessGrant,
	listIssuedPeerKanbanInstanceAccessGrants,
	revokeIssuedPeerKanbanInstanceAccessGrant,
	setIssuedPeerKanbanInstanceAccessGrantPermissionLevel,
} from "../../../src/peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	findPairedPeerKanbanInstanceRecordWithAccessToken,
	listPairedPeerKanbanInstances,
	normalizePeerKanbanInstanceIngressBaseUrl,
	removePairedPeerKanbanInstance,
	resolvePairedPeerKanbanInstanceByNameOrId,
	upsertPairedPeerKanbanInstance,
} from "../../../src/peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceAccessStorageDirectoryPath } from "../../../src/peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import {
	readOrCreatePersistentKanbanInstanceIdentity,
	readPeerKanbanInstanceAccessLocalSettings,
	setPersistentKanbanInstanceDisplayName,
	updatePeerKanbanInstanceAccessLocalSettings,
} from "../../../src/peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { createTempDir } from "../../utilities/temp-dir";

function useIsolatedRuntimeHome() {
	const home = createTempDir("kanban-peer-instance-access-stores-");
	vi.stubEnv("HOME", home.path);
	vi.stubEnv("USERPROFILE", home.path);
	return home;
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("持久实例身份与本机设置", () => {
	it("首次读取生成身份，之后保持不变；改名不换 ID", async () => {
		useIsolatedRuntimeHome();
		const first = await readOrCreatePersistentKanbanInstanceIdentity();
		expect(first.persistentKanbanInstanceId).toMatch(/^[a-z0-9]{12}$/u);
		expect(await readOrCreatePersistentKanbanInstanceIdentity()).toEqual(first);
		const renamed = await setPersistentKanbanInstanceDisplayName("  ws-b   16 寸 ");
		expect(renamed).toEqual({ ...first, displayName: "ws-b 16 寸" });
		expect(await readOrCreatePersistentKanbanInstanceIdentity()).toEqual(renamed);
	});

	it("并发首次读取只生成一个身份", async () => {
		useIsolatedRuntimeHome();
		const identities = await Promise.all(
			Array.from({ length: 8 }, () => readOrCreatePersistentKanbanInstanceIdentity()),
		);
		expect(new Set(identities.map((identity) => identity.persistentKanbanInstanceId)).size).toBe(1);
	});

	it("默认不接收新任务、不放任务被认领、不接收跨实例文件推送、不开对端入口；各项独立更新", async () => {
		useIsolatedRuntimeHome();
		expect(await readPeerKanbanInstanceAccessLocalSettings()).toEqual({
			acceptsNewTasksFromPeerInstances: false,
			releasesTasksToPeerInstances: false,
			acceptsPeerFileTransfers: false,
			ingressListener: null,
		});
		await updatePeerKanbanInstanceAccessLocalSettings({ ingressListener: { host: "127.0.0.1", port: 3611 } });
		expect(await updatePeerKanbanInstanceAccessLocalSettings({ acceptsNewTasksFromPeerInstances: true })).toEqual({
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: false,
			acceptsPeerFileTransfers: false,
			ingressListener: { host: "127.0.0.1", port: 3611 },
		});
		expect(await updatePeerKanbanInstanceAccessLocalSettings({ releasesTasksToPeerInstances: true })).toEqual({
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: true,
			acceptsPeerFileTransfers: false,
			ingressListener: { host: "127.0.0.1", port: 3611 },
		});
		expect(await updatePeerKanbanInstanceAccessLocalSettings({ acceptsPeerFileTransfers: true })).toEqual({
			acceptsNewTasksFromPeerInstances: true,
			releasesTasksToPeerInstances: true,
			acceptsPeerFileTransfers: true,
			ingressListener: { host: "127.0.0.1", port: 3611 },
		});
	});

	it("没有认领开关和文件推送开关的旧设置文件按关读取", async () => {
		useIsolatedRuntimeHome();
		const path = `${getPeerKanbanInstanceAccessStorageDirectoryPath()}/peer-kanban-instance-access-local-settings.json`;
		await mkdir(getPeerKanbanInstanceAccessStorageDirectoryPath(), { recursive: true });
		await writeFile(
			path,
			JSON.stringify({
				schemaVersion: 1,
				settings: { acceptsNewTasksFromPeerInstances: true, ingressListener: null },
			}),
		);
		const loaded = await readPeerKanbanInstanceAccessLocalSettings();
		expect(loaded.releasesTasksToPeerInstances).toBe(false);
		expect(loaded.acceptsPeerFileTransfers).toBe(false);
	});
});

describe("所属实例签发的 grant", () => {
	it("只落盘令牌哈希，文件权限 0600，视图不含令牌", async () => {
		useIsolatedRuntimeHome();
		const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "read",
		});
		const path = `${getPeerKanbanInstanceAccessStorageDirectoryPath()}/issued-peer-kanban-instance-access-grants.json`;
		const persisted = await readFile(path, "utf8");
		expect(persisted).not.toContain(accessToken);
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(JSON.stringify(await listIssuedPeerKanbanInstanceAccessGrants())).not.toContain("accessToken");
		expect(await authenticatePeerKanbanInstanceAccessGrantByAccessToken(accessToken)).toEqual(grant);
		expect(await authenticatePeerKanbanInstanceAccessGrantByAccessToken(`${accessToken}x`)).toBeNull();
		expect(await authenticatePeerKanbanInstanceAccessGrantByAccessToken("")).toBeNull();
	});

	it("降档立即反映在鉴权结果里；撤销后令牌立刻失效且不能再改档", async () => {
		useIsolatedRuntimeHome();
		const { grant, accessToken } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Mac mini",
			permissionLevel: "act_as_user",
		});
		await setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(grant.grantId, "read");
		expect((await authenticatePeerKanbanInstanceAccessGrantByAccessToken(accessToken))?.permissionLevel).toBe("read");
		const revoked = await revokeIssuedPeerKanbanInstanceAccessGrant(grant.grantId);
		expect(revoked.revokedAtEpochMs).not.toBeNull();
		expect(await authenticatePeerKanbanInstanceAccessGrantByAccessToken(accessToken)).toBeNull();
		await expect(setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(grant.grantId, "operate")).rejects.toThrow();
	});

	it("撤销一个 grant 不影响另一个", async () => {
		useIsolatedRuntimeHome();
		const first = await issuePeerKanbanInstanceAccessGrant({ accessorDisplayName: "M2", permissionLevel: "operate" });
		const second = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "Mac mini",
			permissionLevel: "read",
		});
		await revokeIssuedPeerKanbanInstanceAccessGrant(first.grant.grantId);
		expect(await authenticatePeerKanbanInstanceAccessGrantByAccessToken(first.accessToken)).toBeNull();
		expect((await authenticatePeerKanbanInstanceAccessGrantByAccessToken(second.accessToken))?.grantId).toBe(
			second.grant.grantId,
		);
	});

	it("首次握手绑定来访实例；同一令牌换实例身份被拒", async () => {
		useIsolatedRuntimeHome();
		const { grant } = await issuePeerKanbanInstanceAccessGrant({
			accessorDisplayName: "M2",
			permissionLevel: "read",
		});
		const bound = await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
			grantId: grant.grantId,
			accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
			accessorDisplayName: "M2 Max",
		});
		expect(bound).toMatchObject({
			outcome: "bound",
			grant: { boundAccessorPersistentKanbanInstanceId: "aaaaaaaaaaaa", boundAccessorDisplayName: "M2 Max" },
		});
		expect(
			await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
				grantId: grant.grantId,
				accessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
				accessorDisplayName: "冒用者",
			}),
		).toEqual({ outcome: "bound_to_different_accessor_instance" });
		await revokeIssuedPeerKanbanInstanceAccessGrant(grant.grantId);
		expect(
			await bindPeerKanbanInstanceAccessGrantToAccessorInstance({
				grantId: grant.grantId,
				accessorPersistentKanbanInstanceId: "aaaaaaaaaaaa",
				accessorDisplayName: "M2 Max",
			}),
		).toEqual({ outcome: "grant_missing_or_revoked" });
	});

	it("三档逐级包含", () => {
		expect(doesPeerKanbanInstanceAccessPermissionLevelSatisfy("operate", "read")).toBe(true);
		expect(doesPeerKanbanInstanceAccessPermissionLevelSatisfy("operate", "operate")).toBe(true);
		expect(doesPeerKanbanInstanceAccessPermissionLevelSatisfy("operate", "act_as_user")).toBe(false);
		expect(doesPeerKanbanInstanceAccessPermissionLevelSatisfy("read", "operate")).toBe(false);
	});
});

describe("来访实例保存的已配对对端", () => {
	const peer = {
		persistentKanbanInstanceId: "cccccccccccc",
		displayName: "ws-b",
		ingressBaseUrl: "http://100.122.67.39:3611",
		grantId: "grant-1",
		accessToken: "t".repeat(43),
		addedAtEpochMs: 1,
	};

	it("令牌只在带令牌的内部读取里出现，文件权限 0600", async () => {
		useIsolatedRuntimeHome();
		await upsertPairedPeerKanbanInstance(peer);
		const path = `${getPeerKanbanInstanceAccessStorageDirectoryPath()}/paired-peer-kanban-instances.json`;
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(JSON.stringify(await listPairedPeerKanbanInstances())).not.toContain(peer.accessToken);
		expect(
			(await findPairedPeerKanbanInstanceRecordWithAccessToken(peer.persistentKanbanInstanceId))?.accessToken,
		).toBe(peer.accessToken);
	});

	it("重新配对整条替换；按名称或 ID 解析，重名要求用 ID；移除后找不到", async () => {
		useIsolatedRuntimeHome();
		await upsertPairedPeerKanbanInstance(peer);
		await upsertPairedPeerKanbanInstance({ ...peer, ingressBaseUrl: "http://127.0.0.1:3612", grantId: "grant-2" });
		expect(await listPairedPeerKanbanInstances()).toHaveLength(1);
		expect((await resolvePairedPeerKanbanInstanceByNameOrId("WS-B")).grantId).toBe("grant-2");
		expect((await resolvePairedPeerKanbanInstanceByNameOrId("cccccccccccc")).grantId).toBe("grant-2");
		await upsertPairedPeerKanbanInstance({ ...peer, persistentKanbanInstanceId: "dddddddddddd" });
		await expect(resolvePairedPeerKanbanInstanceByNameOrId("ws-b")).rejects.toThrow(/实例 ID/u);
		await expect(resolvePairedPeerKanbanInstanceByNameOrId("nope")).rejects.toThrow();
		expect(await removePairedPeerKanbanInstance("dddddddddddd")).toBe(true);
		expect(await removePairedPeerKanbanInstance("dddddddddddd")).toBe(false);
	});

	it("入口地址只接受不带路径和凭据的 http(s)", () => {
		expect(normalizePeerKanbanInstanceIngressBaseUrl(" http://100.1.2.3:3611/ ")).toBe("http://100.1.2.3:3611");
		expect(normalizePeerKanbanInstanceIngressBaseUrl("https://ws-b.example.ts.net")).toBe(
			"https://ws-b.example.ts.net",
		);
		for (const bad of ["ftp://x", "http://u:p@x:1", "http://x:1/api", "http://x:1?a=1", "not a url"]) {
			expect(() => normalizePeerKanbanInstanceIngressBaseUrl(bad)).toThrow();
		}
	});
});

describe("配对码", () => {
	it("往返；残缺或被截断的配对码给出可读错误", () => {
		const payload = {
			pairingCodeVersion: 1 as const,
			owningPersistentKanbanInstanceId: "eeeeeeeeeeee",
			owningDisplayName: "ws-a",
			grantId: "grant-9",
			accessToken: "k".repeat(43),
		};
		const code = encodePeerKanbanInstancePairingCode(payload);
		expect(decodePeerKanbanInstancePairingCode(`  ${code}\n`)).toEqual(payload);
		expect(() => decodePeerKanbanInstancePairingCode(code.slice(0, 20))).toThrow(/配对码/u);
		expect(() => decodePeerKanbanInstancePairingCode("e30")).toThrow(/配对码/u);
	});
});
