import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
	fetchSingleCoordinationRef,
	pushRefWithLease,
	resolveVerifiedCoordinationRemote,
} from "../cross-device-sync/coordination";
import { createNonInteractiveGitEnv } from "../cross-device-sync/git-refs";
import { parseGitHubRepositorySlugFromRemoteUrl } from "../workspace/git-private-backup-mirror";
import { runGit } from "../workspace/git-utils";
import { digest, maxCiphertextBytes } from "./snapshot";

export const backupRef = "refs/kanban-backups/intent/v1";
class MissingBackupRef extends Error {}
const networkTimeout = 5 * 60_000;
const tracking = "refs/backup-cache/v1";
const file = "snapshot.age";
const oidPattern = /^[0-9a-f]{40}$/u;

async function git(cwd: string, args: string[], stdin?: string, signal?: AbortSignal) {
	const result = await runGit(cwd, ["-c", "core.hooksPath=/dev/null", ...args], {
		env: createNonInteractiveGitEnv({
			GIT_AUTHOR_NAME: "Backup",
			GIT_COMMITTER_NAME: "Backup",
			GIT_AUTHOR_EMAIL: "backup@localhost",
			GIT_COMMITTER_EMAIL: "backup@localhost",
			GIT_NO_REPLACE_OBJECTS: "1",
		}),
		stdin,
		timeoutMs: networkTimeout,
		signal,
		trimStdout: false,
		maxBufferBytes: 96 * 1024 * 1024,
	});
	if (!result.ok && args[0] === "fetch" && /couldn't find remote ref/iu.test(result.stderr))
		throw new MissingBackupRef();
	if (!result.ok) throw new Error("备份仓读写失败");
	return result.stdout;
}

async function initBare(dir: string) {
	await mkdir(dir, { recursive: true, mode: 0o700 });
	await git(dir, ["init", "--bare", "--template=", "--object-format=sha1", "."]);
}

async function readBlob(dir: string, oid: string) {
	if (!oidPattern.test(oid)) throw new Error("版本号不合法");
	return git(dir, ["cat-file", "blob", oid + ":" + file]);
}

export async function privateRemote(repo: string) {
	const url = await resolveVerifiedCoordinationRemote(repo);
	if (!parseGitHubRepositorySlugFromRemoteUrl(url)) throw new Error("只接收核验通过的私有 GitHub 伴生仓");
	return url;
}

// 独立裸仓避免工作仓的分支、索引、对象、镜像操作接触备份内容。
export function repository(repo: string, directory: string, verify = privateRemote, signal?: AbortSignal) {
	const cache = join(directory, "objects.git");
	async function fetchHead() {
		const remote = await verify(repo);
		await initBare(cache);
		const head = await fetchSingleCoordinationRef(cache, remote, backupRef, tracking, {
			timeoutMs: networkTimeout,
			signal,
		});
		return { remote, head };
	}
	async function readRemote<T>(remote: string, latestOnly: boolean, fn: (temp: string, head: string) => Promise<T>) {
		// 查询与推送不共享引用。最新恢复和推送回读只取一版，列历史只取提交和树。
		await mkdir(directory, { recursive: true, mode: 0o700 });
		const temp = await mkdtemp(join(directory, "check-"));
		try {
			await initBare(temp);
			// Git 只有在已登记的部分克隆远端下才允许对象缺失。仅在临时裸仓中登记已核验的地址。
			if (!latestOnly) {
				await git(temp, ["remote", "add", "source", remote]);
				await git(temp, ["config", "remote.source.promisor", "true"]);
				await git(temp, ["config", "remote.source.partialclonefilter", "blob:none"]);
			}
			await git(
				temp,
				[
					"fetch",
					"--no-tags",
					"--no-recurse-submodules",
					latestOnly ? "--depth=1" : "--filter=blob:none",
					"--",
					latestOnly ? remote : "source",
					backupRef + ":" + tracking,
				],
				undefined,
				signal,
			);
			return await fn(temp, (await git(temp, ["rev-parse", tracking])).trim());
		} finally {
			await rm(temp, { recursive: true, force: true });
		}
	}
	async function readBack(remote: string, head: string, expected: string) {
		if ((await verify(repo)) !== remote) throw new Error("伴生仓已切换");
		await readRemote(remote, true, async (temp, actual) => {
			if (actual !== head || digest(await readBlob(temp, head)) !== expected) throw new Error("异地回读校验失败");
		});
	}
	return {
		async publish(ciphertext: string) {
			if (!ciphertext.startsWith("-----BEGIN AGE ENCRYPTED FILE-----\n") || ciphertext.length > maxCiphertextBytes)
				throw new Error("密文格式或大小不符");
			const { remote, head } = await fetchHead();
			const hash = digest(ciphertext);
			let oid = head;
			// 上次已推送但进程未及记录成功时，重试只核验同一份密文。
			if (!head || digest(await readBlob(cache, head)) !== hash) {
				const blob = (await git(cache, ["hash-object", "-w", "--stdin"], ciphertext)).trim();
				const tree = (await git(cache, ["mktree"], "100644 blob " + blob + "\t" + file + "\n")).trim();
				oid = (
					await git(cache, ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", "Encrypted snapshot"])
				).trim();
				const result = await pushRefWithLease({
					repoPath: repo,
					sourceRepoPath: cache,
					timeoutMs: networkTimeout,
					signal,
					remote,
					sourceOid: oid,
					destinationRef: backupRef,
					expectedOldOid: head,
				});
				if (result.outcome !== "updated") throw new Error("推送未确认");
			}
			if (!oid) throw new Error("未找到版本");
			await readBack(remote, oid, hash);
			const commits = (await git(cache, ["rev-list", "--first-parent", oid])).trim().split("\n");
			const sizes = await git(
				cache,
				["cat-file", "--batch-check=%(objectsize)"],
				commits.map((id) => id + ":" + file + "\n").join(""),
			);
			const bytes = sizes
				.trim()
				.split("\n")
				.reduce((sum, size) => sum + Number(size), 0);
			if (!Number.isSafeInteger(bytes)) throw new Error("历史大小核对失败");
			return { oid, bytes };
		},
		async history() {
			return readRemote(await verify(repo), false, async (temp, head) => {
				const lines = await git(temp, ["log", "--first-parent", "--format=%H %cI", head]);
				return lines
					.trim()
					.split("\n")
					.map((line) => {
						const [version, time] = line.split(" ");
						return { version, time };
					});
			}).catch((error: unknown) => {
				if (error instanceof MissingBackupRef) return [];
				throw error;
			});
		},
		async read(version?: string) {
			const remote = await verify(repo);
			return readRemote(remote, !version, async (temp, head) => {
				if (!version) return readBlob(temp, head);
				if (
					!oidPattern.test(version) ||
					!(await git(temp, ["rev-list", "--first-parent", head])).split("\n").includes(version)
				)
					throw new Error("版本不存在");
				// 检查所选版本属于专用引用，再从已核验的来源补取单个密文。
				if ((await verify(repo)) !== remote) throw new Error("伴生仓已切换");
				await git(
					temp,
					[
						"fetch",
						"--no-tags",
						"--no-recurse-submodules",
						"--depth=1",
						"--refetch",
						"--no-filter",
						"--",
						"source",
						version,
					],
					undefined,
					signal,
				);
				return readBlob(temp, version);
			});
		},
	};
}
