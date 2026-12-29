import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { afterEach, expect, it, vi } from "vitest";
import { resolveVerifiedCoordinationRemote } from "../../../src/cross-device-sync/coordination";
import { confirmedRecipient, userTerminal } from "../../../src/user-intent-backup/keys";
import { publishRelay, RelayQuotaError } from "../../../src/user-intent-backup/relay";
import { backupRef, repository } from "../../../src/user-intent-backup/repository";
import {
	backupDirectory,
	backupStatus,
	formatStatus,
	initialize,
	runBackup,
	setRelay,
} from "../../../src/user-intent-backup/service";
import { capture, digest, encryptSnapshot, restoreSnapshot } from "../../../src/user-intent-backup/snapshot";
import {
	appendRecordLines,
	createRecordsStorage,
	ensureRecordsRoot,
	withSnapshotLock,
} from "../../../src/user-intent-records/records-storage";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

afterEach(() => vi.unstubAllEnvs());

const store = (repo: string, dir: string) => repository(repo, dir, resolveVerifiedCoordinationRemote);
async function setup() {
	const fixture = createIsolatedGitTestWorkspaceFixture();
	vi.stubEnv("HOME", fixture.isolatedHomeDirectoryPath);
	vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
	const root = join(fixture.isolatedHomeDirectoryPath, "records");
	const dir = backupDirectory(root);
	const primary = fixture.createBareRepository({ repositoryDirectoryName: "public.git" });
	const remote = fixture.createBareRepository({ repositoryDirectoryName: "private.git" });
	remote.runGit(["config", "uploadpack.allowFilter", "true"]);
	remote.runGit(["config", "uploadpack.allowReachableSHA1InWant", "true"]);
	function machine(name: string) {
		const device = fixture.createNonBareRepository({ repositoryDirectoryName: name, initialBranchName: "main" });
		device.runGit(["remote", "add", "origin", primary.repositoryPath]);
		device.runGit(["remote", "add", "companion", remote.repositoryPath]);
		device.runGit(["config", "kanban.crossDeviceSync.coordinationRemote", "companion"]);
		return device;
	}
	const local = machine("a");
	const peer = machine("b");
	const repo = local.repositoryPath;
	const identity = await generateIdentity();
	const recipient = await identityToRecipient(identity);
	await ensureRecordsRoot(createRecordsStorage(root));
	await mkdir(join(root, "utterances"));
	await writeFile(join(root, "utterances", "sample.jsonl"), '{"text":"合成测试数据🙂"}\n');
	await initialize(root, repo, recipient);
	return { root, dir, repo, local, peer, remote, primary, identity, recipient };
}

it("变更两次，移除本机台账与缓存，异机分别恢复首版和最新版，逐文件字节一致", async () => {
	const { root, dir, peer, remote, primary, identity } = await setup();
	expect(await store(peer.repositoryPath, dir).history()).toEqual([]);
	const before = await capture(root);
	const first = await runBackup(root, { store });
	expect(first?.errors).toEqual([]);
	expect(first?.private.current).toBe(true);
	expect((await runBackup(root, { store, manual: true }))?.private).toEqual(first?.private);
	await appendRecordLines(join(root, "decision-changes.jsonl"), [{ text: "完全合成的决定" }]);
	await mkdir(join(root, "gate", "task-markers"), { recursive: true });
	await writeFile(join(root, "gate", "task-markers", "fake"), "");
	const latest = await capture(root);
	expect((await runBackup(root, { store }))?.errors).toEqual([]);
	expect(remote.runGit(["for-each-ref", "--format=%(refname)"]).stdout.trim()).toBe(backupRef);
	expect(primary.runGit(["for-each-ref"]).stdout.trim()).toBe("");
	expect(remote.runGit(["ls-tree", "--name-only", backupRef]).stdout.trim()).toBe("snapshot.age");
	expect(remote.runGit(["log", "--format=%s", backupRef]).stdout.trim().split("\n")).toEqual([
		"Encrypted snapshot",
		"Encrypted snapshot",
	]);
	expect((await readFile(join(dir, "state.json"), "utf8")).includes("AGE-SECRET-KEY")).toBe(false);
	await rm(root, { recursive: true });
	await rm(dir, { recursive: true });
	const backup = store(peer.repositoryPath, dir);
	const history = await backup.history();
	expect(history).toHaveLength(2);
	const prior = await backup.read(history[1].version);
	const current = await backup.read();
	expect(current).toMatch(/^-----BEGIN AGE ENCRYPTED FILE-----/);
	expect(current).not.toContain("完全合成");
	await expect(restoreSnapshot(current, await generateIdentity(), root)).rejects.toThrow();
	await expect(restoreSnapshot(current.slice(0, -80), identity, root)).rejects.toThrow();
	expect(existsSync(root)).toBe(false);
	await restoreSnapshot(prior, identity, root);
	expect((await capture(root)).files).toEqual(before.files);
	await expect(restoreSnapshot(current, identity, root)).rejects.toThrow("已存在");
	await rm(root, { recursive: true });
	await restoreSnapshot(current, identity, root);
	expect((await capture(root)).files).toEqual(latest.files);
});

it("核验拒绝、断网、推送后中断均保留旧版，恢复后同一密文不重复提交", async () => {
	const { root, dir, repo, remote, local, primary } = await setup();
	expect((await runBackup(root))?.errors).toEqual(["private"]); // 生产入口不把本地路径当作 GitHub 私有仓
	expect(remote.runGit(["for-each-ref"]).stdout.trim()).toBe("");
	expect((await runBackup(root, { store }))?.errors).toEqual([]);
	const prior = remote.runGit(["rev-parse", backupRef]).stdout;
	await appendRecordLines(join(root, "decision-changes.jsonl"), [{ v: 1 }]);
	local.runGit(["remote", "set-url", "--push", "companion", primary.repositoryPath]);
	expect((await runBackup(root, { store }))?.errors).toEqual(["private"]);
	expect(primary.runGit(["for-each-ref"]).stdout.trim()).toBe("");
	expect(remote.runGit(["rev-parse", backupRef]).stdout).toBe(prior);
	local.runGit(["remote", "set-url", "--push", "companion", remote.repositoryPath]);
	await rename(remote.repositoryPath, remote.repositoryPath + ".offline");
	try {
		expect((await runBackup(root, { store }))?.errors).toEqual(["private"]);
	} finally {
		await rename(remote.repositoryPath + ".offline", remote.repositoryPath);
	}
	let checks = 0;
	const interrupted = () =>
		repository(repo, dir, async (path) => {
			if (++checks === 2) throw new Error("模拟回读中断");
			return resolveVerifiedCoordinationRemote(path);
		});
	expect((await runBackup(root, { store: interrupted }))?.errors).toEqual(["private"]);
	expect((await backupStatus(root)).errors).toEqual(["private"]);
	const after = remote.runGit(["rev-parse", backupRef]).stdout;
	expect(after).not.toBe(prior);
	expect((await runBackup(root, { store }))?.errors).toEqual([]);
	expect(remote.runGit(["rev-parse", backupRef]).stdout).toBe(after);
	expect(remote.runGit(["rev-parse", backupRef + "^"]).stdout).toBe(prior);
});

it("按内容和决定节流，第二端独立重试，原子改名、回读并复用同一份密文", async () => {
	const { root, dir, repo } = await setup();
	const now = Date.now();
	const first = await runBackup(root, { store, now });
	await setRelay(root, true);
	const failRelay = async () => {
		throw new Error("offline");
	};
	const failed = await runBackup(root, { store, relay: failRelay, now });
	expect(failed?.errors).toEqual(["relay"]);
	expect(failed?.private).toEqual(first?.private);
	expect(formatStatus(await backupStatus(root))).toContain("可能已满");
	await setRelay(root, false);
	expect(await backupStatus(root)).toMatchObject({ relay: null, errors: [] });
	await setRelay(root, true);
	const copies: string[] = [];
	const relay = async (directory: string, time: number, ciphertext: string) =>
		publishRelay(directory, time, ciphertext, async (cwd, batch) => {
			if (batch.startsWith("-get ")) return;
			expect(batch).toContain("rename /snapshots/.tmp-");
			expect(batch).toContain("get /snapshots/" + time + "-" + digest(ciphertext) + ".age");
			copies.push(await readFile(join(cwd, "snapshot.age"), "utf8"));
			await copyFile(join(cwd, "snapshot.age"), join(cwd, "check.age"));
		});
	const options = { store, relay };
	expect((await runBackup(root, { ...options, now }))?.relay?.current).toBe(true);
	expect(copies).toEqual([await store(repo, dir).read()]);
	await appendRecordLines(join(root, "utterances", "sample.jsonl"), [{ v: 1 }], root);
	await runBackup(root, { ...options, now: now + 60_000 });
	expect(copies).toHaveLength(1);
	await runBackup(root, { ...options, now: now + 4 * 60 * 60 * 1000 });
	expect(copies).toHaveLength(2);
	await appendRecordLines(join(root, "decision-changes.jsonl"), [{ v: 2 }]);
	await runBackup(root, { ...options, now: now + 4 * 60 * 60 * 1000 + 60_000 });
	expect(copies).toHaveLength(3);
	expect(copies[2]).toEqual(await store(repo, dir).read());
});

it("中转机满卷仍保留私有仓和上次成功时间，空间恢复后重试同一密文", async () => {
	const { root, dir, repo } = await setup();
	await setRelay(root, true);
	const copies: string[] = [];
	const relay = async (_dir: string, _time: number, ciphertext: string) => {
		copies.push(ciphertext);
		if (copies.length === 2) throw new RelayQuotaError("synthetic-detail");
	};
	const first = await runBackup(root, { store, relay });
	expect(first?.relay?.current).toBe(true);
	await appendRecordLines(join(root, "decision-changes.jsonl"), [{ v: 1 }]);
	const failed = await runBackup(root, { store, relay });
	expect(failed?.errors).toEqual(["relay_full"]);
	expect(failed?.private.current).toBe(true);
	expect(failed?.relay).toEqual({ lastSuccess: first?.relay?.lastSuccess, current: false });
	const message = formatStatus(await backupStatus(root));
	expect(message).toContain("空间或配额已满");
	expect(message).toContain("448 MiB");
	expect(message).toContain("64 MiB");
	expect(message).not.toContain("synthetic-detail");
	const recovered = await runBackup(root, { store, relay });
	expect(recovered?.errors).toEqual([]);
	expect(recovered?.relay?.current).toBe(true);
	expect(recovered?.latestBytes).toBe(Buffer.byteLength(copies[1]));
	expect(copies[2]).toBe(copies[1]);
	expect(await store(repo, dir).history()).toHaveLength(2);
});

it("持有快照锁时追加等待，排除锁、残留临时文件，拒绝软链", async () => {
	const { root, recipient } = await setup();
	const path = join(root, "pending-items.jsonl");
	let pending: Promise<void> | undefined;
	await withSnapshotLock(root, async () => {
		pending = appendRecordLines(path, [{ text: "synthetic" }]);
		await writeFile(join(root, "unused.123.234.0123456789abcdef.tmp"), "bad");
		expect(await readdir(root)).not.toContain("pending-items.jsonl");
	});
	await pending;
	const snapshot = await capture(root);
	expect([...snapshot.files.keys()].sort()).toEqual([
		"format-version.json",
		"pending-items.jsonl",
		"utterances/sample.jsonl",
	]);
	expect(await encryptSnapshot(snapshot, recipient)).toMatch(/^-----BEGIN AGE/);
	await symlink(path, join(root, "alias"));
	await expect(capture(root)).rejects.toThrow("非普通文件");
});

it("只在独立终端允许密钥操作，清空后重新复制且解密验证成功才返回公钥", async () => {
	expect(userTerminal({ TERM_PROGRAM: "Apple_Terminal" })).toBe(true);
	for (const env of [
		{ TMUX: "test" },
		{ KANBAN_TASK_ID: "test" },
		{ TERM_PROGRAM: "kanban" },
		{ CODEX_THREAD_ID: "test" },
	])
		expect(userTerminal({ TERM_PROGRAM: "Apple_Terminal", ...env })).toBe(false);
	let saved = "";
	let clipboard = "";
	let restore = false;
	const io = {
		write: (key: string) => {
			clipboard = key;
			return "";
		},
		clear: () => {
			clipboard = "";
			return "";
		},
		read: () => clipboard,
		confirm: async (message: string) => {
			if (message.includes("已复制")) saved = clipboard;
			if (message.includes("重新复制")) {
				expect(clipboard.length).toBe(0);
				clipboard = restore ? saved : await generateIdentity();
			}
		},
	};
	await expect(confirmedRecipient(io)).rejects.toThrow();
	expect(clipboard.length).toBe(0);
	restore = true;
	const recipient = await confirmedRecipient(io);
	expect(recipient === (await identityToRecipient(saved))).toBe(true);
	expect(clipboard.length).toBe(0);
});
it("损坏的待发缓存会告警并重拍，不妨碍以后更新。运行中的状态不误报中断", async () => {
	const { root, dir, repo } = await setup();
	const offline = () =>
		repository(repo, dir, async () => {
			throw new Error("offline");
		});
	await runBackup(root, { store: offline });
	const entry = (await readdir(dir)).find((f) => f.endsWith(".age"));
	if (!entry) throw new Error("没有缓存");
	await writeFile(join(dir, entry), "broken");
	expect((await runBackup(root, { store }))?.errors).toEqual(["cache"]);
	let seen = false;
	const inspect = () =>
		repository(repo, dir, async (path) => {
			const status = await backupStatus(root);
			seen = status.enabled && status.running && status.errors.length === 0;
			return resolveVerifiedCoordinationRemote(path);
		});
	expect((await runBackup(root, { store: inspect }))?.private.current).toBe(true);
	expect(seen).toBe(true);
	await appendRecordLines(join(root, "task-decision-dependencies.jsonl"), [{ v: 1 }]);
	expect((await runBackup(root, { store }))?.errors).toEqual([]);
	expect(await store(repo, dir).history()).toHaveLength(2);
});

it("若上次已改名，重试只回读已有目标。中转机错误内容不能记成功", async () => {
	const { dir } = await setup();
	const send = vi.fn(async (cwd: string, batch: string) => {
		expect(batch.startsWith("-get ")).toBe(true);
		await writeFile(join(cwd, "check.age"), "synthetic ciphertext");
	});
	await publishRelay(dir, 123, "synthetic ciphertext", send);
	expect(send).toHaveBeenCalledTimes(1);
	await expect(publishRelay(dir, 123, "damaged", send)).rejects.toThrow("校验失败");
});

it("停机中止保留未完成队列，不记为业务失败，下一轮完成", async () => {
	const { root, repo, dir } = await setup();
	const controller = new AbortController();
	const interrupted = () =>
		repository(repo, dir, async () => {
			controller.abort();
			throw new Error("abort");
		});
	await expect(runBackup(root, { store: interrupted, signal: controller.signal })).rejects.toMatchObject({
		name: "AbortError",
	});
	expect(await backupStatus(root)).toMatchObject({ errors: ["interrupted"], running: false });
	expect((await runBackup(root, { store }))?.private.current).toBe(true);
});
