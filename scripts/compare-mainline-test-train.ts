import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { dispatch, serve } from "../src/mainline-test-train/comparison/dispatch";
import { execute } from "../src/mainline-test-train/comparison/execute";
import { assignment, commit, deviceId } from "../src/mainline-test-train/comparison/protocol";
import { terminateOwnDescendantProcessesSync } from "../src/mainline-test-train/terminate-own-descendant-processes";
import { acquireSqliteKernelLock } from "../src/validation-cache/sqlite-kernel-lock";
import { isRvfReviewerSession } from "../test/utilities/host-test-resource-concurrency-gate";

async function main() {
	const args = process.argv.slice(2);
	if (isRvfReviewerSession()) throw new Error("审核席禁止运行全量对照");
	if (args.length === 1 && args[0] === "--execute" && process.send) {
		const root = z.string().parse(process.env.HOME);
		// 监督进程即使被硬杀，仍由执行者持有独立的内核锁，直至最后一个阶段停止。
		const orphan = () => {
			terminateOwnDescendantProcessesSync();
			process.exit(2);
		};
		process.once("disconnect", orphan);
		process.once("message", async (payload) => {
			const lock = await acquireSqliteKernelLock(join(dirname(root), "execution.sqlite"));
			try {
				const { job, seed } = z.strictObject({ job: assignment, seed: z.string() }).parse(payload);
				process.send?.(lock.acquired ? await execute(job, seed, root) : "busy");
			} catch {
				process.send?.("aborted");
			} finally {
				if (lock.acquired) await lock.release();
				process.off("disconnect", orphan);
				if (process.connected) process.disconnect();
			}
		});
		return;
	}
	if (args.length === 1 && (args[0] === "--worker" || args[0] === "--local-worker")) {
		await serve(args[0] === "--worker");
		return;
	}
	const { values } = parseArgs({
		args,
		options: { "target-commit": { type: "string" }, device: { type: "string" }, help: { type: "boolean" } },
	});
	if (values.help) {
		process.stdout.write(
			"npm run train:compare -- --target-commit <干净 HEAD 的 40 位 SHA> --device <已登记设备 ID>\n仅生成隔离对照报告，不签发正式收据。\n",
		);
		return;
	}
	const controller = new AbortController();
	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(signal, () => controller.abort());
	const result = await dispatch(
		process.cwd(),
		commit.parse(values["target-commit"]),
		deviceId.parse(values.device),
		controller.signal,
	);
	process.stdout.write(`${JSON.stringify(result)}\n`);
	process.exitCode =
		result.status === "concluded" &&
		result.report.comparison === "matched" &&
		typeof result.report.local === "object" &&
		result.report.local.status === "passed"
			? 0
			: 2;
}
main().catch((error) => {
	process.stderr.write(`[train:compare] ${error instanceof Error ? error.message : "对照中断"}\n`);
	process.exitCode = 2;
});
