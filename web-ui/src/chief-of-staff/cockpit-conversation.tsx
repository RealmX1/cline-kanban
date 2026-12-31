import type { ConversationView } from "@chief-conversation";
import { TRPCClientError } from "@trpc/client";
import { useMemo } from "react";
import {
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime as issueNonce,
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests as readNonce,
} from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import {
	BrowserAccessLost,
	type ChangeSelection,
	ConversationPanel,
	type ConversationTransport,
	type ReferenceProps,
	RejectedInput,
	RemoteUnavailable,
	StaleReference,
} from "./conversation-panel";

export type { ConversationReference } from "./conversation-panel";

function denied(error: unknown) {
	if (!(error instanceof TRPCClientError)) return false;
	const response = error.meta?.response;
	const status = response instanceof Response ? response.status : undefined;
	return status === 401 || status === 403 || ["UNAUTHORIZED", "FORBIDDEN"].includes(error.data?.code);
}
async function renew() {
	const status = await fetch("/api/passcode/status", { credentials: "same-origin", cache: "no-store" });
	if (status.status === 401 || status.status === 403) throw new BrowserAccessLost();
	if (!status.ok) throw new Error("暂时无法连接看板");
	const auth = await status.json();
	if (auth?.authenticated !== true) throw new BrowserAccessLost();
	try {
		await issueNonce();
	} catch (error) {
		if (denied(error)) throw new BrowserAccessLost();
		throw error;
	}
}
async function connect<T>(action: (api: ReturnType<typeof getRuntimeTrpcClient>["chiefConversation"]) => Promise<T>) {
	try {
		if (!readNonce()) await renew();
		return await action(getRuntimeTrpcClient(null).chiefConversation);
	} catch (error) {
		if (error instanceof TRPCClientError) {
			if (denied(error)) throw new BrowserAccessLost();
			if (error.data?.code === "CONFLICT") {
				if (error.message.startsWith("引用已失效")) throw new StaleReference(error.message);
				throw new RejectedInput(error.message);
			}
			if (error.data?.code === "SERVICE_UNAVAILABLE") throw new RejectedInput("对话服务暂不可用，草稿已保留");
			if (error.data?.code === "BAD_REQUEST")
				throw new RejectedInput(
					error.message === "这条消息不适合发往体验会话" ||
						error.message === "识别原文未通过内容检查，请清空语音草稿后手动输入。"
						? error.message
						: "消息或引用无效，请核对后再发",
				);
		}
		throw error;
	}
}

async function reviewTrialInput(input: ChangeSelection | { action: "reconsider"; inputId: string; revision: string }) {
	if (!readNonce()) await renew();
	try {
		await getRuntimeTrpcClient(null).chiefTrial.act.mutate(input, {
			context: { sendAsIndependentHttpRequest: true },
			signal: AbortSignal.timeout(90000),
		});
		window.dispatchEvent(new Event("chief-trial-changed"));
	} catch (error) {
		if (denied(error)) throw new BrowserAccessLost();
		if (error instanceof TRPCClientError) {
			if (error.data?.code === "CONFLICT") throw new RejectedInput("全局 Agent 正忙，请稍后再核对。");
			if (error.data?.code === "PRECONDITION_FAILED")
				throw new StaleReference("这次核对已过期，请查看当前试用状态。");
		}
		throw error;
	}
}

export const cockpitConversationTransport: ConversationTransport = {
	async snapshot(inputId) {
		const read = () => connect((api) => api.snapshot.mutate({ inputId }));
		try {
			return await read();
		} catch (error) {
			// 运行时重启会同时更换本机 Cookie 和页面 nonce。只重试读取，从不重投输入、停止或回答。
			if (!(error instanceof BrowserAccessLost)) throw error;
			await renew();
			return read();
		}
	},
	wait: (after, signal) =>
		connect((api) =>
			api.waitForChange.mutate({ after }, { signal, context: { sendAsIndependentHttpRequest: true } }),
		),
	send: (input) => connect((api) => api.send.mutate(input)),
	stop: (inputId, turnId) => connect((api) => api.stop.mutate({ inputId, turnId })),
	reconsider: (inputId, revision) => reviewTrialInput({ action: "reconsider", inputId, revision }),
	decideChange: ({ action, inputId, revision, selectionId }) =>
		reviewTrialInput({ action, inputId, revision, selectionId }),
};

type Forward = ReturnType<typeof getRuntimeTrpcClient>["cockpit"]["forward"];
type Request = Extract<Parameters<Forward["mutate"]>[0]["request"], { name: `conversation${string}` }>;

export function conversationAt(owner: string): ConversationTransport {
	async function call(request: Request, signal?: AbortSignal) {
		if (!readNonce()) await renew();
		const timeout = AbortSignal.timeout(request.name === "conversationStart" ? 100000 : 45000);
		const result = await getRuntimeTrpcClient(null)
			.cockpit.forward.mutate(
				{ owner, request },
				{
					signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
					context: { sendAsIndependentHttpRequest: true },
				},
			)
			.catch((error) => {
				if (denied(error)) throw new BrowserAccessLost();
				throw error;
			});
		// 进入隧道后丢失结果只会返回 unknown。握手阶段拒绝时草稿仍可编辑。
		if (
			request.name === "conversationSend" &&
			["old", "incompatible", "disabled", "denied", "invalid", "offline", "busy"].includes(result.status)
		) {
			throw new RejectedInput("未能发送，草稿已保留。");
		}
		switch (result.status) {
			// 两端运行时已按操作名校验和裁剪返回值。
			case "ok":
				return result.data;
			case "stale_reference":
				throw new StaleReference("引用已失效，请重新选择要讨论的版本");
			case "conflict":
				throw new RejectedInput(result.reason ?? "当前回合已变化，请核对对话后再发。");
			case "bad_input":
				throw new RejectedInput(result.reason ?? "消息或引用无效，请核对后再发。");
			case "old":
			case "incompatible":
				throw new RemoteUnavailable("old");
			case "disabled":
			case "denied":
				throw new RemoteUnavailable("denied");
			case "busy":
				throw new RemoteUnavailable("busy");
			default:
				throw new Error("未确认对端结果");
		}
	}
	return {
		async snapshot(inputId, signal) {
			const read = () => call({ name: "conversationSnapshot", input: { inputId } }, signal);
			const snapshot = (await read().catch(async (error) => {
				if (!(error instanceof BrowserAccessLost)) throw error;
				await renew();
				return read();
			})) as ConversationView | { startRevision: string | null };
			if ("startRevision" in snapshot) throw new RemoteUnavailable("off", snapshot.startRevision);
			return snapshot;
		},
		wait: (after, signal) => call({ name: "conversationWait", input: { after } }, signal) as Promise<string | null>,
		send: (input) => call({ name: "conversationSend", input }) as Promise<ConversationView>,
		stop: (inputId, turnId) =>
			call({ name: "conversationStop", input: { inputId, turnId } }) as Promise<ConversationView>,
		start: async (revision) => {
			await call({ name: "conversationStart", input: { revision } });
		},
	};
}

export function CockpitConversation(props: ReferenceProps) {
	const owner = props.peer?.id;
	const transport = useMemo(() => (owner ? conversationAt(owner) : cockpitConversationTransport), [owner]);
	return <ConversationPanel key={owner ?? "local"} {...props} embedded={transport} />;
}
