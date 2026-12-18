import { randomUUID } from "node:crypto";
import type { PublicMainConfirmation, PublicMainScope } from "../core/api-contract";
import { runGit } from "../workspace/git-utils";
import { readRefOid } from "./git-refs";
import { digest, publicDestination, publicGitEnv, publicMainRef } from "./public-first";

export async function publicationApprovalMode(path: string) {
	const read = async (key: string) => {
		const value = await runGit(path, ["config", "--local", "--get-all", `kanban.crossDeviceSync.${key}`], {
			trimStdout: false,
			env: publicGitEnv(),
		});
		if (value.exitCode === 1 && !value.stderr && !value.stdout) return null;
		if (!value.ok || value.stderr) throw new Error("无法核对公开确认配置。");
		return value.stdout.replace(/\n$/, "");
	};
	const mode = await read("publicationApproval");
	const hasKey = (await read("publisherKey")) !== null;
	if (mode === null) return hasKey ? "signature" : "prompt";
	if (hasKey && (mode === "none" || mode === "prompt"))
		throw new Error("项目已配置独立发布公钥，不能同时启用非签名模式。");
	if (mode === "prompt" || mode === "none" || mode === "signature") return mode;
	throw new Error("公开确认模式无效或重复，请检查项目配置。");
}

export function publicationDigest(ref: string, base: string, candidate: string) {
	return digest(["kanban-publication-v1", ref, base, candidate].join("\n"));
}

// 等待标识仅交给调用方。浏览器的决定由同一个 CLI 签收，才表示已送达，最终推送结果由 Git 核对。
interface Waiter {
	workspaceId: string;
	item: PublicMainConfirmation;
	decision: boolean | null;
	timer: NodeJS.Timeout;
	notify?: () => void;
	acknowledge?: (accepted: boolean) => void;
	broadcast: () => void;
}

export class PublicMainConfirmations {
	private readonly pending = new Map<string, Waiter>();

	list(workspaceId: string) {
		return Array.from(this.pending.values())
			.filter((v) => v.workspaceId === workspaceId)
			.map((v) => v.item);
	}

	revision(workspaceId: string) {
		const ids = this.list(workspaceId).map((item) => item.id);
		return ids.length ? digest(ids.join("/")) : undefined;
	}

	private remove(key: string, delivered = false) {
		const entry = this.pending.get(key);
		if (!entry) return;
		this.pending.delete(key);
		clearTimeout(entry.timer);
		entry.notify?.();
		entry.acknowledge?.(delivered);
		entry.broadcast();
	}

	private expire(key: string, ms: number) {
		const timer = setTimeout(() => this.remove(key), ms);
		timer.unref();
		return timer;
	}

	async request(workspaceId: string, path: string, scope: PublicMainScope, broadcast: () => void): Promise<string> {
		const ref = await publicMainRef(path);
		if (
			!ref ||
			(await publicationApprovalMode(path)) !== "prompt" ||
			scope.approval !== publicationDigest(ref, scope.base, scope.candidate) ||
			(await readRefOid(path, ref)) !== scope.base ||
			(await readRefOid(
				path,
				`refs/kanban-pending/${digest(ref)}/${scope.gitDirectoryHash}/${scope.base}/${scope.candidate}`,
			)) !== scope.candidate
		)
			throw new Error("公开主线或待发布记录已变化，请重新准备。");
		const { url } = await publicDestination(path, ref);
		const range = `${scope.base}..${scope.candidate}`;
		const [count, details] = await Promise.all([
			runGit(path, ["rev-list", "--count", range], { env: publicGitEnv() }),
			runGit(
				path,
				["log", "--no-show-signature", "--no-notes", "--max-count=100", "--format=%H%x00%an%x00%s", range],
				{ env: publicGitEnv() },
			),
		]);
		if (!count.ok || !/^[1-9]\d*$/.test(count.stdout) || !details.ok) throw new Error("无法核对公开提交范围。");
		const commits = details.stdout.split("\n").map((line) => {
			const [sha, author, title] = line.split("\0");
			if (!sha || !author || title === undefined) throw new Error("无法核对提交摘要。");
			return { sha, title: title.slice(0, 240), author: author.slice(0, 100) };
		});
		const previous = this.list(workspaceId);
		if (previous.length >= 20 || previous.some((item) => item.approval === scope.approval))
			throw new Error("已有公开确认正在等待，请在看板通知中处理。");
		const key = randomUUID();
		const { gitDirectoryHash: _gitDirectoryHash, ...visible } = scope;
		const item = {
			...visible,
			id: randomUUID(),
			createdAt: Date.now(),
			target: url.startsWith("/") ? "本机 Git 仓库" : url,
			count: Number(count.stdout),
			commits,
		};
		this.pending.set(key, { workspaceId, item, decision: null, timer: this.expire(key, 15_000), broadcast });
		broadcast();
		return key;
	}

	// 一次长轮询短于 HTTP 代理的空闲超时。客户端需要在下一次请求中签收同一决定。
	async wait(workspaceId: string, key: string, signal?: AbortSignal, received?: boolean) {
		const waiter = this.pending.get(key);
		if (!waiter || waiter.workspaceId !== workspaceId || waiter.notify)
			throw new Error("确认请求已失效，请重新准备。");
		const abort = () => this.remove(key);
		if (signal?.aborted) {
			abort();
			throw new Error("等待已中断。");
		}
		if (received !== undefined) {
			if (waiter.decision !== received) throw new Error("确认结果不匹配。");
			this.remove(key, true);
			return received;
		}
		// 决定后签收截止时间固定，不允许迟到的请求重置计时。
		if (waiter.decision !== null) return waiter.decision;
		clearTimeout(waiter.timer);
		waiter.timer = this.expire(key, 60_000);
		await new Promise<void>((resolve) => {
			const timeout = setTimeout(resolve, 45_000);
			waiter.notify = () => {
				clearTimeout(timeout);
				resolve();
			};
			signal?.addEventListener("abort", abort, { once: true });
		});
		signal?.removeEventListener("abort", abort);
		delete waiter.notify;
		if (this.pending.get(key) !== waiter) throw new Error("公开确认已失效。");
		if (waiter.decision === null) {
			clearTimeout(waiter.timer);
			waiter.timer = this.expire(key, 15_000);
		}
		return waiter.decision;
	}

	async decide(workspaceId: string, id: string, approval: string, approved: boolean) {
		const match = Array.from(this.pending).find(
			([, entry]) => entry.workspaceId === workspaceId && entry.item.id === id,
		);
		if (!match) return false;
		const [key, request] = match;
		if (request.decision !== null || request.item.approval !== approval) return false;
		request.decision = approved;
		return new Promise<boolean>((resolve) => {
			request.acknowledge = resolve;
			clearTimeout(request.timer);
			request.timer = this.expire(key, 15_000);
			request.notify?.();
		});
	}
}
