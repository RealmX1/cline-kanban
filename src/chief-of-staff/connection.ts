import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { TRPCError } from "@trpc/server";
import { previewStorage, safeForPreview } from "./board-port";
import {
	type ConversationDriver,
	ConversationError,
	type ConversationInput,
	ConversationService,
} from "./conversation";

/** 仅用于主动装配的本机隔离实例。事件只通知快照失效，连接重建后重新核实本人身份。 */
export class ConversationConnection {
	private readonly epoch = randomUUID();
	private generation = 0;
	private readonly listeners = new Set<() => void>();
	private readonly detach: () => void;
	private closed = false;
	constructor(private readonly service: ConversationService) {
		this.detach = service.subscribe(() => this.notify());
	}
	private get token() {
		return `${this.epoch}:${this.generation}`;
	}
	private notify() {
		this.generation++;
		for (const wake of this.listeners) wake();
	}
	async snapshot(inputId?: string) {
		if (this.closed) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
		// 先取代号。读取开场时有新消息，下次等待会立即返回。
		const generation = this.token;
		const data = await this.service.snapshot(inputId);
		return { ...data, generation };
	}
	wait(after: string, signal?: AbortSignal) {
		return new Promise<string | null>((resolve) => {
			if (this.closed || signal?.aborted || after !== this.token) {
				resolve(this.closed ? null : this.token);
				return;
			}
			const finish = () => {
				clearTimeout(timer);
				this.listeners.delete(finish);
				signal?.removeEventListener("abort", finish);
				resolve(this.closed ? null : this.token);
			};
			const timer = setTimeout(finish, 20000);
			timer.unref();
			this.listeners.add(finish);
			signal?.addEventListener("abort", finish, { once: true });
		});
	}
	async send(input: ConversationInput, session: string, check: () => Promise<boolean>, openedFromInstanceId?: string) {
		if (this.closed) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
		if (input.voiceInput && !safeForPreview(input.voiceInput.original))
			throw new TRPCError({ code: "BAD_REQUEST", message: "识别原文未通过内容检查，请清空语音草稿后手动输入。" });
		if (!safeForPreview(input.text) || !safeForPreview(JSON.stringify(input.itemRef ?? input.conflictRef ?? null)))
			throw new TRPCError({ code: "BAD_REQUEST", message: "这条消息不适合发往体验会话" });
		// 已受理操作重查时，不要求来源至今仍然存在。正文、目标和撰写证据仍逐一比对。
		if (
			(input.itemRef || input.conflictRef) &&
			(await this.service.snapshot(input.inputId)).inputStatus === "not_found" &&
			!(await check().catch(() => {
				throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "暂时无法核对引用" });
			}))
		)
			throw new TRPCError({ code: "CONFLICT", message: "引用已失效，请重新选择要讨论的版本" });
		try {
			await this.service.submit(input, session, openedFromInstanceId);
			return await this.snapshot(input.inputId);
		} catch (error) {
			if (error instanceof ConversationError) throw new TRPCError({ code: "CONFLICT", message: error.message });
			throw error;
		}
	}
	async stop(inputId: string, turnId?: string) {
		if (this.closed) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
		try {
			await this.service.stop(inputId, turnId);
			return await this.snapshot(inputId);
		} catch (error) {
			if (error instanceof ConversationError) throw new TRPCError({ code: "CONFLICT", message: error.message });
			throw error;
		}
	}
	async close() {
		if (this.closed) return;
		this.closed = true;
		this.detach();
		this.notify();
		await this.service.close();
	}
}

/** 显式指定当前隔离实例的原话目录。未指定时只读写试用根目录，不回退日常看板。 */
export async function openIsolatedConversation(
	root: string,
	instanceId: string,
	driver: ConversationDriver,
	intentRoot = join(root, "intent"),
) {
	const { board, state, save } = await previewStorage(root, instanceId, false, intentRoot);
	const service = new ConversationService(board, driver, state, save);
	await service.recover();
	return new ConversationConnection(service);
}
