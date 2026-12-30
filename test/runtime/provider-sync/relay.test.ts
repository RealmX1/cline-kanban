import type * as ChildProcess from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { sftp } from "../../../src/provider-sync/relay";
import { createTempDir } from "../../utilities/temp-dir";

let directory: ReturnType<typeof createTempDir>;
// 直接启动临时目录内的 SFTP 子系统，不使用 SSH、不经过用户的网络或配置。
vi.mock("node:child_process", async () => {
	const actual = await vi.importActual<typeof ChildProcess>("node:child_process");
	return {
		...actual,
		spawn(file: string, args: string[], options: ChildProcess.SpawnOptions) {
			if (file !== "/usr/bin/sftp" || !args.includes("-oStrictHostKeyChecking=yes")) throw new Error("缺少主机校验");
			const child = actual.spawn(file, ["-D", "/usr/libexec/sftp-server -P hardlink", "-q", "-b", "-"], options);
			if (!child.stdin) throw new Error();
			const original = child.stdin.end.bind(child.stdin);
			vi.spyOn(child.stdin, "end").mockImplementation((batch: unknown) =>
				original(String(batch).replaceAll("/config/", `${directory.path}/`)),
			);
			return child;
		},
	};
});
afterEach(() => directory?.cleanup());
it.skipIf(!existsSync("/usr/libexec/sftp-server"))(
	"禁用硬链接时并发首发只有一台成功，后续可覆盖更新并清除临时密文",
	async () => {
		directory = createTempDir("provider-sftp");
		const relay = sftp("kanban-config", AbortSignal.timeout(10000));
		const name = `${randomBytes(32).toString("hex")}-b.bin`;
		expect(await relay.get(name)).toBeNull();
		const attempts = Array.from({ length: 6 }, () => randomBytes(256));
		const results = await Promise.allSettled(attempts.map((bytes) => relay.put(name, bytes, true)));
		expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const data = attempts[results.findIndex((result) => result.status === "fulfilled")];
		expect((await stat(`${directory.path}/${name}`)).mode & 0o777).toBe(0o644);
		await expect(relay.put(name, randomBytes(256), true)).rejects.toThrow();
		expect((await relay.get(name))?.equals(data)).toBe(true);
		const newer = randomBytes(100);
		await relay.put(name, newer, false);
		expect((await relay.get(name))?.equals(newer)).toBe(true);
		expect(await readdir(directory.path)).toEqual([name]);
	},
	15000,
);
