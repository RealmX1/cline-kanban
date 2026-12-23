import { canOverlap, type ModelRequest, type ModelResponse, modelRequest } from "./model-protocol";
import { interpretLocalInput, pickRecords, readReportTurn, startTrialCodex, trialDriver } from "./native";

if (!process.send || !process.connected) throw new Error("缺少本机服务管道");
const root = process.cwd();
const driver = trialDriver(root);
const pending = new Map<string, { kind: ModelRequest["kind"]; controller: AbortController }>();
function notify(result: ModelResponse) {
	if (process.connected) process.send?.(result, () => {});
}
async function perform(id: string, request: ModelRequest, signal: AbortSignal) {
	switch (request.kind) {
		case "pick":
			return pickRecords(root, request.catalog, request.question, signal);
		case "choose":
			return (await driver.choose?.(request.text, signal)) ?? null;
		case "seed":
			return (await driver.seed?.(signal)) ?? null;
		case "interpret":
			return interpretLocalInput(root, request.text, request.subject, signal, request.cancelled, request.context);
		case "read":
			return readReportTurn(root, request.threadId, request.text, signal);
		case "turn":
			return driver.run({
				...request,
				signal,
				onStart: async (threadId, turnId) => notify({ id, threadId, turnId }),
			});
	}
}
let close: (() => Promise<void>) | undefined;
process.once("disconnect", () => {
	for (const active of pending.values()) active.controller.abort();
	void close?.();
});
process.on("message", (raw) => {
	const parsed = modelRequest.safeParse(raw);
	if (!parsed.success) {
		process.disconnect?.();
		return;
	}
	const envelope = parsed.data;
	if ("cancel" in envelope) {
		pending.get(envelope.cancel)?.controller.abort();
		return;
	}
	const { id, request } = envelope;
	if (pending.has(id) || [...pending.values()].some((item) => !canOverlap(item.kind, request.kind))) {
		notify({ id, failed: true });
		return;
	}
	const controller = new AbortController();
	pending.set(id, { kind: request.kind, controller });
	const finish = (result: ModelResponse) => {
		pending.delete(id);
		notify(result);
	};
	void perform(id, request, controller.signal).then(
		(value) => finish({ id, value }),
		() => finish({ id, failed: true }),
	);
});
function disconnect() {
	if (process.connected) process.disconnect?.();
}
void startTrialCodex(root, disconnect).then((stop) => {
	close = stop;
	if (process.connected) notify({ ready: true });
	else void stop();
}, disconnect);
