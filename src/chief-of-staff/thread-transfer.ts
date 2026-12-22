import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import {
	assertCodexNativeTurnsCoverCapturedPaginatedHistory,
	assertTranscriptInsideCodexHome,
	copyCodexPaginatedHistoryReadDependencies,
	withStoppedCodexNativeThreadWriterLock as lock,
	readCodexConversationTurns,
	readCodexPaginatedHistoryLineage,
	readNativeThreadRow,
	safeForPreview,
	transferConversationDatabases,
} from "./board-port";
import { privateDirectory } from "./hosting";
import { nativeHome, openPreviewThread, withPreviewCodex } from "./native";
import type { Reservation } from "./topics";

async function transcript(home: string, thread: string) {
	const files = (await readdir(join(home, "sessions"), { recursive: true })).filter((f) => f.endsWith(".jsonl"));
	const path = String(readNativeThreadRow(home, thread).rollout_path);
	const rel = assertTranscriptInsideCodexHome(await realpath(home), await realpath(path));
	const name = relative(join(await realpath(home), "sessions"), await realpath(path));
	if (!rel.startsWith(`sessions${sep}`) || !files.includes(name)) throw new Error("原生分身记录不唯一");
	return { path: join(home, rel), name, files };
}

export function checkHistoryItem(item: Record<string, unknown>) {
	if (!["userMessage", "agentMessage", "reasoning"].includes(String(item.type)))
		throw new Error("有不可转交的工具或外部材料");
	const parts: string[] = [];
	function visit(value: unknown) {
		if (typeof value === "string") parts.push(value);
		else if (Array.isArray(value)) value.forEach(visit);
		else if (value && typeof value === "object") {
			for (const [key, v] of Object.entries(value)) {
				if (key === "type") {
					if (!["text", "input_text", "output_text", "summary_text", "reasoning_text"].includes(v))
						throw new Error("有不可转交的工具或外部材料");
				} else if (key !== "id") visit(v);
			}
		}
	}
	for (const [key, value] of Object.entries(item)) if (key !== "id" && key !== "type") visit(value);
	if (
		parts.some((value) => !safeForPreview(value)) ||
		!safeForPreview(parts.join("")) ||
		!safeForPreview(parts.join(" "))
	)
		throw new Error("有不可转交的历史");
}
async function fingerprint(home: string, path: string, id: string) {
	const lineage = await readCodexPaginatedHistoryLineage(home, path, id);
	return createHash("sha256")
		.update(JSON.stringify(lineage.map((l) => [l.rolloutSegmentId, l.byteLength, l.sha256])))
		.digest("hex");
}

export function threadTransfer(root: string) {
	const source = nativeHome(root);
	const base = join(`${nativeHome(root)}-cards`);
	const destination = (r: Reservation) => join(base, r.id);
	const cwd = (r: Reservation) => join(root, "worktrees", r.id);
	return {
		destination,
		cwd,
		async copy(r: Reservation, turns: string[]) {
			const id = r.subject.thread,
				target = destination(r);
			privateDirectory(base);
			privateDirectory(target);
			// 从未发布过的中间状态独占一个新目录，禁止就地覆盖无法判定写者的副本。
			const staged = await mkdtemp(join(target, "snapshot-"));
			try {
				const result = await lock(source, id, async (guard) => {
					const { path, name } = await transcript(source, id);
					const lineage = await readCodexPaginatedHistoryLineage(source, path, id);
					const output = join(staged, "sessions", name);
					await mkdir(dirname(output), { recursive: true, mode: 0o700 });
					await copyFile(path, output);
					guard.assertWriterLocksStillValid();
					await transferConversationDatabases({
						historyRolloutSegmentId: lineage[0].rolloutSegmentId,
						sourceHome: source,
						targetHome: staged,
						nativeSessionId: id,
						targetTranscriptPath: output,
						backupDirectoryPath: join(staged, "backup"),
						replaceExisting: false,
						writerLockGuard: guard,
					});
					await copyCodexPaginatedHistoryReadDependencies({
						sourceHome: source,
						targetHome: staged,
						lineage,
						ownedNativeSessionIds: [id],
						writerLockGuard: guard,
					});
					const duplicate = await readCodexPaginatedHistoryLineage(staged, output, id);
					if (lineage.map((l) => l.sha256).join() !== duplicate.map((l) => l.sha256).join())
						throw new Error("复制的历史与源不符");
					guard.assertWriterLocksStillValid();
					return { hash: await fingerprint(source, path, id), lineage };
				});
				// 只恢复与读取，不向任务投送首轮。这里会让临时原生进程取得目标锁，退出后再次核实。
				await withPreviewCodex(
					staged,
					cwd(r),
					async (port) => {
						await openPreviewThread(port, cwd(r), { method: "thread/resume", threadId: id });
						const history = await readCodexConversationTurns(port, id);
						assertCodexNativeTurnsCoverCapturedPaginatedHistory(result.lineage, history);
						if (
							!history.length ||
							turns.some((turn) => !history.some((t) => t.id === turn && t.status === "completed"))
						)
							throw new Error("缺少原讨论回合");
						for (const turn of history) {
							if (turn.status !== "completed") throw new Error("有未确认的历史");
							for (const item of turn.items) checkHistoryItem(item);
						}
					},
					() => {},
					AbortSignal.timeout(45000),
				);
				const { path, files } = await transcript(staged, id);
				if (files.length !== 1) throw new Error("任务目录混入其他会话");
				await rm(join(staged, "backup"), { force: true, recursive: true });
				await rm(join(staged, "config.toml"), { force: true });
				const targetHash = await fingerprint(staged, path, id);
				return { nativeHash: result.hash, targetHash, segment: staged.slice(target.length + 1) };
			} catch (error) {
				// 未发布目录没有卡片绑定。主动锁仍在时保留现场。
				await lock(staged, id, async (guard) => {
					guard.assertWriterLocksStillValid();
					await rm(staged, { recursive: true, force: true });
				}).catch(() => {});
				throw error;
			}
		},
		async verify<T>(r: Reservation, publish: () => T) {
			if (!r.segment || !r.nativeHash || !r.targetHash) throw new Error("缺少移交凭据");
			const target = join(destination(r), r.segment);
			const id = r.subject.thread;
			return lock(source, id, async (first) =>
				lock(target, id, async (second) => {
					const original = await transcript(source, id);
					const copied = await transcript(target, id);
					if (
						copied.files.length !== 1 ||
						(await fingerprint(source, original.path, id)) !== r.nativeHash ||
						(await fingerprint(target, copied.path, id)) !== r.targetHash
					)
						throw new Error("移交后历史发生变化");
					first.assertWriterLocksStillValid();
					second.assertWriterLocksStillValid();
					return publish();
				}),
			);
		},
	};
}
