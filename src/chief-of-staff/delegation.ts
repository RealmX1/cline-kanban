import type { BoardPort, ChairReceipt, ChairRequest, LocalPort, Reading } from "./board-port";
import type { Exchange } from "./conversation";
import { interpretLocalInput } from "./native";

type Interpret = (message: Exchange, expected: string | null) => Promise<Reading>;
type Create = Extract<ChairRequest, { kind: "create" }>;

/** 隔离实例的一次委托。操作号由上游持久请求分配，恢复时重放同一批号。 */
export async function delegate(
	control: LocalPort,
	write: (request: ChairRequest) => Promise<ChairReceipt>,
	request: {
		create: Create;
		registerId: string;
		startId: string;
		reference: string;
	},
) {
	const { create, reference } = request;
	const { workspaceId, delegationId } = create;
	const card = await write(create);
	if (card.result !== "created") throw new Error("未确认建卡");
	const target = {
		version: create.version,
		workspaceId,
		delegationId,
		taskId: card.taskId,
		createdAt: card.createdAt,
	};
	const registered = await write({
		...target,
		kind: "register",
		operationId: request.registerId,
		references: [reference],
	});
	if (
		registered.result !== "registered" ||
		registered.taskId !== card.taskId ||
		registered.createdAt !== card.createdAt ||
		!registered.references?.includes(reference)
	)
		throw new Error("登记未核实");
	const started = await write({ ...target, kind: "start", references: [reference], operationId: request.startId });
	if (started.result !== "started" || started.taskId !== card.taskId || started.createdAt !== card.createdAt)
		throw new Error("未确认首启");
	await control.bind(delegationId, { workspaceId, taskId: card.taskId, taskCreatedAt: card.createdAt }, reference);
	return target;
}

export function localInterpretation(root: string, control: LocalPort): Interpret {
	return async (message, reference) =>
		interpretLocalInput(root, message.text, reference ? await control.subject(reference) : null);
}
export function withDelegation(
	board: BoardPort,
	control: LocalPort,
	device: string,
	associate: (m: Exchange) => Promise<string | null>,
	interpret: Interpret,
): BoardPort {
	return {
		...board,
		async recoverInputs(messages) {
			await control.reconcileInputs(new Set(messages.map((m) => m.inputId)));
			await control.patrol().catch(() => undefined);
		},
		async reserveInput(m) {
			await control.reserve(m.inputId, m.text, await associate(m), m.recordedAt);
		},
		async record(m) {
			await board.record(m);
			const item = (await control.read()).inputs.find((i) => i.id === m.inputId);
			if (!item) throw new Error("缺少待核实记录");
			if (item.result !== "pending") {
				if (item.reference && !item.checked) await control.patrol(item.id);
				return;
			}
			try {
				const reading = await interpret(m, item.expected);
				await control.apply(m.inputId, m.text, reading, device);
				if (!m.replyTo && item.expected && ["revise", "withdraw"].includes(reading.kind)) {
					const state = await control.read();
					const earlier = state.inputs.filter(
						(i) => i.id !== m.inputId && i.expected === item.expected && i.result === "clarify",
					);
					if (earlier.length === 1) await control.resolveInput(earlier[0].id, m.inputId);
				}
				if (m.replyTo) {
					const previous = (await control.read()).inputs.find((i) => i.id === m.replyTo);
					if (previous?.result === "clarify") await control.resolveInput(previous.id, m.inputId);
				}
			} catch {
				// 本人证据已经收录。版本冲突或主持不可用保留核实标记，不能把收录误报为失败。
				await control.apply(m.inputId, m.text, { kind: "clarify" }, device).catch(() => undefined);
			}
		},
		async opening(messages) {
			const opening = await board.opening(messages);
			const { state, lines, open } = await control.status();
			const awaiting = state.inputs.filter((i) => i.result === "pending" || i.result === "clarify");
			const notices = [
				awaiting.length ? `${awaiting.length} 条输入待核实` : "",
				open.length ? `${open.length} 件巡检事项未关闭` : "",
			].filter(Boolean);
			const original = opening.shortTerm === "尚未接入在途任务" ? "" : opening.shortTerm;
			return {
				...opening,
				shortTerm: [original, ...lines, ...notices].filter(Boolean).join("\n") || opening.shortTerm,
			};
		},
	};
}
