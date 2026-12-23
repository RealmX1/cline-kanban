import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ReflectionApproval, ReflectionSource } from "../core/self-reflection-contract";

// 一次性命令审批只存在于发起它的子回合。拒绝提升整个会话、额外网络策略和不能完整展示的动作。
const plain = z
	.string()
	.min(1)
	.max(8192)
	.refine((s) => s.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(s));
const approval = z.object({
	threadId: plain,
	turnId: plain,
	itemId: plain,
	approvalId: plain.nullish(),
	startedAtMs: z.int().positive(),
	kind: z.literal("command").optional(),
	command: z
		.string()
		.min(1)
		.max(8192)
		.refine((s) => s.trim() !== "" && !/[\p{Cc}\p{Cf}]/u.test(s.replaceAll("\n", "").replaceAll("\t", ""))),
	cwd: plain,
	reason: plain.nullish(),
	environmentId: plain.nullish(),
	additionalPermissions: z.null().optional(),
	networkApprovalContext: z.null().optional(),
	availableDecisions: z.array(z.unknown()).nullish(),
});
interface Pending {
	workspaceId: string;
	view: ReflectionApproval;
	resolve: (accepted: boolean) => void;
}

export class ReflectionApprovals {
	private readonly pending = new Map<string, Pending>();

	list(workspaceId: string) {
		return [...this.pending.values()]
			.filter((p) => p.workspaceId === workspaceId && p.view.expiresAt > Date.now())
			.map((p) => p.view);
	}
	decide(workspaceId: string, id: string, accepted: boolean) {
		const p = this.pending.get(id);
		if (!p || p.workspaceId !== workspaceId || p.view.expiresAt <= Date.now()) return false;
		p.resolve(accepted);
		return true;
	}

	async ask(source: ReflectionSource, method: string, params: Record<string, unknown>, signal: AbortSignal) {
		signal.throwIfAborted();
		if (method === "item/permissions/requestApproval") return { permissions: {}, scope: "turn" };
		if (method === "item/fileChange/requestApproval") return { decision: "decline" };
		if (method !== "item/commandExecution/requestApproval") throw new Error("没有可用的分身交互通道");
		const req = approval.safeParse(params).data;
		if (
			!req ||
			req.threadId === source.nativeSessionId ||
			(req.availableDecisions &&
				(!req.availableDecisions.includes("accept") || !req.availableDecisions.includes("decline")))
		)
			throw new Error("分身审批缺少可核验的单次操作");
		const id = randomUUID(),
			expiresAt = Math.min(req.startedAtMs, Date.now()) + 90_000;
		if (expiresAt <= Date.now()) return { decision: "decline" };
		const view = {
			id,
			taskId: source.taskId,
			childId: req.threadId,
			command: req.command,
			cwd: req.cwd,
			reason: req.reason ?? null,
			environment: req.environmentId ?? null,
			expiresAt,
		};
		const ok = await new Promise<boolean>((resolve) => {
			const settle = (answer: boolean) => {
				if (!this.pending.delete(id)) return;
				signal.removeEventListener("abort", cancel);
				clearTimeout(timer);
				resolve(answer);
			};
			const cancel = () => settle(false);
			const timer = setTimeout(cancel, expiresAt - Date.now());
			timer.unref();
			this.pending.set(id, { workspaceId: source.workspaceId, view, resolve: settle });
			signal.addEventListener("abort", cancel, { once: true });
		});
		return { decision: ok && !signal.aborted && Date.now() < expiresAt ? "accept" : "decline" };
	}
}
