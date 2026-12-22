import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { withHotLookupHome } from "../../../src/task-indexing-support/hot-task-lookup-codex";

it("查卡异常时只回收本次专属目录", async () => {
	let owned = "";
	await expect(
		withHotLookupHome(async (home) => {
			owned = home;
			await writeFile(join(home, "auth.json"), "fixture");
			throw new Error("模拟初始化失败");
		}),
	).rejects.toThrow("模拟初始化失败");
	expect(owned).toBeTruthy();
	expect(existsSync(owned)).toBe(false);
});

it("独立宿主被 SIGKILL 后仍然清理查卡临时目录", { timeout: 30000 }, async () => {
	const child = spawn(
		process.execPath,
		[
			"--import",
			"tsx",
			"--input-type=module",
			"-e",
			`
  import {withHotLookupHome} from './src/task-indexing-support/hot-task-lookup-codex.ts';
  import {writeFile} from 'node:fs/promises';
  import {join} from 'node:path';
  await withHotLookupHome(async home=>{
    await writeFile(join(home,"auth.json"),"fixture");
    process.send(home);
    await new Promise(()=>{});
  });
 `,
		],
		{ stdio: ["ignore", "ignore", "inherit", "ipc"] },
	);
	const exited = once(child, "exit");
	try {
		const home = await Promise.race([
			once(child, "message").then(([path]) => String(path)),
			exited.then(() => {
				throw new Error("测试宿主提前退出");
			}),
		]);
		expect(existsSync(join(home, "auth.json"))).toBe(true);
		child.kill("SIGKILL");
		await exited;
		await vi.waitFor(() => expect(existsSync(home)).toBe(false), { timeout: 10000 });
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await exited;
	}
});
