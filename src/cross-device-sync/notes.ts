// 跨设备共享的 git notes：每条记录是一行 JSON，按提交挂在专用 notes ref 上，经私有协调远端同步。
//
// 合并策略固定为 `cat_sort_uniq`：两台设备对同一提交各写一条时，合并后两行都保留（去重、排序），不会互相覆盖。
// 推送被拒（别的设备先推了）时先取远端、合并，再重推，最多三轮。

import { runGit } from "../workspace/git-utils";
import { resolveVerifiedCoordinationRemote, verifiedCoordinationPushUrl } from "./coordination";
import { createNonInteractiveGitEnv, isConcurrentRefUpdateRejection, readRefOid } from "./git-refs";

const NETWORK_TIMEOUT_MS = 30_000;
const MAX_PUSH_ATTEMPTS = 3;
const NOTES_IDENTITY_ENV = {
	GIT_AUTHOR_NAME: "Kanban Cross-Device Coordination",
	GIT_AUTHOR_EMAIL: "kanban-coordination@localhost",
	GIT_COMMITTER_NAME: "Kanban Cross-Device Coordination",
	GIT_COMMITTER_EMAIL: "kanban-coordination@localhost",
};

/** 部署影响声明。 */
export const DEPLOY_IMPACT_NOTES_REF = "refs/notes/kanban/deploy-impact";
/** 测试列车判绿证明（哪些平台在该提交上判绿过）。 */
export const GREEN_ATTESTATION_NOTES_REF = "refs/notes/kanban/green-attestations";

/** 取回的远端 notes 在本机的跟踪 ref；合并进本机 notes 之前先落在这里。 */
export function toRemoteTrackingNotesRef(notesRef: string): string {
	return notesRef.replace(/^refs\/notes\/kanban\//u, "refs/notes/kanban-remote/");
}

function createNotesEnv(): NodeJS.ProcessEnv {
	return createNonInteractiveGitEnv(NOTES_IDENTITY_ENV);
}

/** 给提交追加一行 JSON 记录（只写本机 notes ref，不联网）。 */
export async function appendNoteLine(input: {
	repoPath: string;
	notesRef: string;
	commitOid: string;
	record: unknown;
}): Promise<void> {
	const line = JSON.stringify(input.record);
	if (line.includes("\n")) throw new Error("notes 记录必须是单行 JSON");
	const appended = await runGit(
		input.repoPath,
		["-c", "commit.gpgsign=false", "notes", "--ref", input.notesRef, "append", "-m", line, input.commitOid],
		{ env: createNotesEnv() },
	);
	if (!appended.ok) throw new Error(appended.error ?? "写入 notes 失败");
}

/** 读取提交上的全部 JSON 记录；解析失败的行忽略。 */
export async function readNoteRecords(repoPath: string, notesRef: string, commitOid: string): Promise<unknown[]> {
	const shown = await runGit(repoPath, ["notes", "--ref", notesRef, "show", commitOid]);
	if (!shown.ok) return [];
	const records: unknown[] = [];
	for (const line of shown.stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			records.push(JSON.parse(trimmed));
		} catch {
			// 人工或旧格式的行不参与判定。
		}
	}
	return records;
}

/** 该 notes ref 上有记录的全部提交；ref 不存在时为空集。批量读取前先用它筛掉没有记录的提交。 */
export async function listAnnotatedCommitOids(repoPath: string, notesRef: string): Promise<Set<string>> {
	const listed = await runGit(repoPath, ["notes", "--ref", notesRef, "list"]);
	if (!listed.ok) throw new Error(listed.error ?? "列出 notes 失败");
	return new Set(
		listed.stdout
			.split("\n")
			.map((line) => line.trim().split(/\s+/u)[1] ?? "")
			.filter(Boolean),
	);
}

async function fetchRemoteNotes(repoPath: string, remote: string, notesRef: string): Promise<string | null> {
	const trackingRef = toRemoteTrackingNotesRef(notesRef);
	const fetched = await runGit(
		repoPath,
		[
			"-c",
			"core.hooksPath=/dev/null",
			"fetch",
			"--no-tags",
			"--no-write-fetch-head",
			"--no-recurse-submodules",
			"--refmap=",
			"--",
			remote,
			`+${notesRef}:${trackingRef}`,
		],
		{ env: createNonInteractiveGitEnv(), timeoutMs: NETWORK_TIMEOUT_MS },
	);
	if (!fetched.ok) {
		if (/couldn't find remote ref/iu.test(fetched.stderr)) {
			// 远端没有这份 notes（例如换过协调仓）时，清掉旧的跟踪副本，避免把它当成最新数据。
			await runGit(repoPath, ["update-ref", "-d", trackingRef]);
			return null;
		}
		throw new Error(fetched.stderr || fetched.error || "fetch notes 失败");
	}
	return await readRefOid(repoPath, trackingRef);
}

/** 把远端 notes 合并进本机：本机还没有时直接采用远端。 */
async function mergeRemoteNotesIntoLocal(repoPath: string, notesRef: string, remoteNotesOid: string): Promise<void> {
	const localOid = await readRefOid(repoPath, notesRef);
	if (!localOid) {
		const adopted = await runGit(repoPath, ["update-ref", notesRef, remoteNotesOid]);
		if (!adopted.ok) throw new Error(adopted.error ?? "采用远端 notes 失败");
		return;
	}
	if (localOid === remoteNotesOid) return;
	const merged = await runGit(
		repoPath,
		[
			"-c",
			"commit.gpgsign=false",
			"notes",
			"--ref",
			notesRef,
			"merge",
			"--strategy=cat_sort_uniq",
			"--quiet",
			remoteNotesOid,
		],
		{ env: createNotesEnv() },
	);
	if (!merged.ok) throw new Error(merged.error ?? "合并 notes 失败");
}

/**
 * 只把远端 notes 取到跟踪 ref，不合并、不改本机 notes：供只读使用方取最新数据，
 * 不与 runtime 定时同步或收尾声明争用同一个 notes ref。返回失败原因；成功（含远端还没有该 ref）返回 null。
 */
export async function fetchNotesToTrackingRef(input: { repoPath: string; notesRef: string }): Promise<string | null> {
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		await fetchRemoteNotes(input.repoPath, remote, input.notesRef);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export type NotesSyncOutcome = "pushed" | "fetched" | "unchanged" | "unknown";

/**
 * 与私有协调远端同步一个 notes ref：先取远端并合并；`push` 为 true 时再推送（被拒则重取、重合并、重推）。
 * 协调远端不可用时返回 unknown 并附原因，不抛出。
 */
export async function syncNotesWithCoordinationRemote(input: {
	repoPath: string;
	notesRef: string;
	push: boolean;
}): Promise<{ outcome: NotesSyncOutcome; detail: string | null }> {
	try {
		const remote = await resolveVerifiedCoordinationRemote(input.repoPath);
		for (let attempt = 0; attempt < MAX_PUSH_ATTEMPTS; attempt += 1) {
			const remoteOid = await fetchRemoteNotes(input.repoPath, remote, input.notesRef);
			if (remoteOid) await mergeRemoteNotesIntoLocal(input.repoPath, input.notesRef, remoteOid);
			const localOid = await readRefOid(input.repoPath, input.notesRef);
			if (!input.push) return { outcome: remoteOid ? "fetched" : "unchanged", detail: null };
			if (!localOid || localOid === remoteOid) return { outcome: "unchanged", detail: null };
			const pushed = await runGit(
				input.repoPath,
				[
					"-c",
					"core.hooksPath=/dev/null",
					"push",
					"--no-follow-tags",
					"--recurse-submodules=no",
					"--porcelain",
					"--no-verify",
					`--force-with-lease=${input.notesRef}:${remoteOid ?? ""}`,
					"--",
					await verifiedCoordinationPushUrl(input.repoPath, remote),
					`${localOid}:${input.notesRef}`,
				],
				{ env: createNonInteractiveGitEnv(), timeoutMs: NETWORK_TIMEOUT_MS },
			);
			if (pushed.ok) {
				await runGit(input.repoPath, ["update-ref", toRemoteTrackingNotesRef(input.notesRef), localOid]);
				return { outcome: "pushed", detail: null };
			}
			if (!isConcurrentRefUpdateRejection(pushed.output)) {
				return { outcome: "unknown", detail: pushed.output || pushed.error };
			}
		}
		return { outcome: "unknown", detail: `notes 推送连续 ${MAX_PUSH_ATTEMPTS} 次被并发写入抢先` };
	} catch (error) {
		return { outcome: "unknown", detail: error instanceof Error ? error.message : String(error) };
	}
}
