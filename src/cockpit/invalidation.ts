import { randomUUID } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
	getLegacyGuidedVerificationStatePath,
	getPostDeployVerificationStatePath,
} from "../deployment/post-deploy-verification-state";
import { getDispatchedWorkMonitoringDirectory } from "../dispatched-work-monitoring/monitoring-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { getWorkspaceDirectoryPath, getWorkspacesRootPath } from "../state/workspace-state";
import { decisionFiles } from "../user-intent-records/cockpit-projection";
import { recordsPaths, resolveUserIntentRecordsRootDirectory } from "../user-intent-records/records-storage";
import { handlingDirectory } from "./records";
import { registryPath } from "./registry";

// 只给通过浏览器校验的长请求发失效标识。共享文件观察器，不订阅全量看板 WS。
export function createInvalidation() {
	const clients = new Set<() => void>();
	const watchers = new Map<string, FSWatcher>();
	let generation = randomUUID();
	let changed = false;
	function invalidate() {
		generation = randomUUID();
		if (changed) return;
		changed = true;
		setTimeout(() => {
			changed = false;
			for (const notify of [...clients]) notify();
		}, 350).unref();
	}
	let watched: string[] = [];
	let fingerprint: string | undefined;
	async function verifyFiles() {
		const paths = watched;
		const indexFiles = await decisionFiles().catch(() => []);
		const version = (
			await Promise.all(
				[...paths, ...indexFiles].map(async (p) => {
					const s = await stat(p).catch(() => null);
					return s ? `${s.ino}.${s.mtimeMs}.${s.size}` : "-";
				}),
			)
		).join("/");
		if (paths !== watched) return;
		if (fingerprint !== undefined && version !== fingerprint) invalidate();
		fingerprint = version;
	}
	function observe(ids: string[]) {
		const root = resolveUserIntentRecordsRootDirectory();
		const dirs = new Set([
			root,
			recordsPaths.utteranceDirectory(root),
			getRuntimeHomePath(),
			getWorkspacesRootPath(),
			join(getRuntimeHomePath(), "task-conversation-session-operations", "explicit-session-stop-markers"),
			getDispatchedWorkMonitoringDirectory(),
			handlingDirectory(),
			...ids.map((id) => getWorkspaceDirectoryPath(id)),
		]);
		const paths = [...dirs].map((dir) =>
			dir === handlingDirectory()
				? join(dir, "handling.sqlite")
				: dir === getDispatchedWorkMonitoringDirectory()
					? join(dir, "pending-items.json")
					: dir === getWorkspacesRootPath()
						? join(dir, "index.json")
						: dir,
		);
		paths.push(
			registryPath(),
			getPostDeployVerificationStatePath(),
			getLegacyGuidedVerificationStatePath(),
			recordsPaths.pendingItems(root),
			recordsPaths.revisionNotifications(root),
		);
		if (JSON.stringify(paths) !== JSON.stringify(watched)) {
			watched = paths;
			fingerprint = undefined;
			void verifyFiles();
		}
		for (const [dir, observer] of watchers)
			if (!dirs.has(dir)) {
				observer.close();
				watchers.delete(dir);
			}
		for (const dir of dirs) {
			if (watchers.has(dir)) continue;
			try {
				const observer = watch(dir, { persistent: false }, (_, file) => {
					if (
						!file ||
						file === "handling.sqlite" ||
						file === "task-message-injections.json" ||
						file === "sources.sqlite" ||
						file === "post-deploy-verification-state.json" ||
						file === "guided-verification-state.json" ||
						((dir === root || dir === recordsPaths.utteranceDirectory(root)) &&
							(/\.jsonl$/.test(file) || file === "format-version.json")) ||
						dir.endsWith("explicit-session-stop-markers") ||
						/^(board|sessions|workspace-state-snapshot-commit|agent-raised-pending-user-decisions|pending-items|handling|index|workspace-index)\.json$/.test(
							file,
						)
					)
						invalidate();
				});
				observer.on("error", () => {
					observer.close();
					watchers.delete(dir);
				});
				watchers.set(dir, observer);
			} catch {
				/* 来源可能尚未初始化，下一次订阅重试，定时重新核对。 */
			}
		}
	}
	function wait(since: string, signal?: AbortSignal) {
		if (since !== generation || signal?.aborted) return Promise.resolve(generation);
		return new Promise<string>((resolve) => {
			const finish = () => {
				clearTimeout(timeout);
				clients.delete(finish);
				signal?.removeEventListener("abort", finish);
				resolve(generation);
			};
			const timeout = setTimeout(() => {
				void verifyFiles().then(finish);
			}, 24000);
			clients.add(finish);
			void verifyFiles();
			signal?.addEventListener("abort", finish, { once: true });
		});
	}
	return {
		invalidate,
		observe,
		wait,
		get generation() {
			return generation;
		},
		dispose() {
			for (const w of watchers.values()) w.close();
			watchers.clear();
			invalidate();
		},
	};
}
