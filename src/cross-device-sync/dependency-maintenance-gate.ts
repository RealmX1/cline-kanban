import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import { tryReserveDependencies } from "../../scripts/dependency-gate.mjs";
import { inspectHostTestResourceGateActivity } from "../../test/utilities/host-test-resource-concurrency-gate";
import { lockedFileSystem } from "../fs/locked-file-system";
import { acquireMainlineTestTrainLock } from "../mainline-test-train/mainline-test-train-watermark-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { validationPlatformKey } from "../validation-cache/shared-validation-receipt-store";
import { describeIndependentBackupRouteOccupancy, tryAcquireBaseRefLock } from "./base-ref-lock";

// 兼顾未接入闸门的旧工作树和手工启动的 npm。只读取进程名及参数，不持久化命令行。
export async function hasUnmanagedInstaller() {
	const { stdout } = await promisify(execFile)("ps", ["-axo", "command="], {
		timeout: 5000,
		maxBuffer: 16 * 1024 * 1024,
	});
	return stdout.split("\n").some((line) => isDependencyCommand(line.trim()));
}

export function isDependencyCommand(line: string) {
	const args = /^(?:\/.*?\/)?(?:node\s+.*?\/npm-cli\.js|npm)(?:\s+|$)(.*)$/u.exec(line)?.[1];
	if (!args) return false;
	return /^(?:(?:--prefix\s+\S+|--?\S+)\s+)*(?:ci|i|install|add|rebuild|update|uninstall|remove|prune|dedupe|link|un|up|run (?:build|web:build|build:train|test:guarded|verify:packaged-browser|e2e|dev:full|web:dev))(?:\s|$)/u.test(
		args,
	);
}

/** 所有锁均非阻塞。必须在回调内重读状态，直到 npm 退出、核对和失败记账完毕才放行。 */
export async function withIdleDependencies<T>(
	repo: string,
	gitCommonDirectory: string,
	action: () => Promise<T>,
	unmanagedBusy: () => Promise<boolean>,
) {
	const base = await tryAcquireBaseRefLock({ repoPath: repo, baseRef: "main", ownerLabel: "dependencies" });
	if (!base.acquired) return null;
	let failed = false;
	const releases: Array<() => Promise<void> | void> = [base.lock.release];
	try {
		if (await describeIndependentBackupRouteOccupancy(repo)) return null;
		const publication = await lockedFileSystem
			.acquireLock({
				path: join(getRuntimeHomePath(), ".local-deployment-shared-state-publication"),
				retries: 0,
			})
			.catch((error) => {
				if (error.code === "ELOCKED") return null;
				throw error;
			});
		if (!publication) return null;
		releases.push(publication);
		const platform = validationPlatformKey();
		for (const platformKey of [platform, `${platform}-overlap`]) {
			const lock = await acquireMainlineTestTrainLock({ gitCommonDirectory, platformKey, runId: randomUUID() });
			if (!lock.acquired) return null;
			releases.push(lock.release);
		}
		const release = tryReserveDependencies("write");
		if (!release) return null;
		releases.push(release);
		if (inspectHostTestResourceGateActivity().busy || (await unmanagedBusy())) return null;
		return await action();
	} catch (error) {
		failed = true;
		throw error;
	} finally {
		await releaseLocks(releases, failed);
	}
}
async function releaseLocks(releases: Array<() => void | Promise<void>>, failed: boolean) {
	let firstError: unknown;
	for (const release of releases.reverse()) {
		try {
			await release();
		} catch (error) {
			firstError ??= error;
		}
	}
	if (!failed && firstError) throw firstError;
}
