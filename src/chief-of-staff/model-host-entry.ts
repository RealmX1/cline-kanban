import { type ModelRequest, type ModelResponse, modelRequest } from "./model-protocol";
import { interpretLocalInput, pickRecords, readReportTurn, trialDriver } from "./native";

if (!process.send || !process.connected) throw new Error("缺少本机服务管道");
const root = process.cwd();
const driver = trialDriver(root);
let active: { id: string; controller: AbortController } | undefined;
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
process.on("disconnect", () => active?.controller.abort());
process.on("message", (raw) => {
	const parsed = modelRequest.safeParse(raw);
	if (!parsed.success) {
		process.disconnect?.();
		return;
	}
	const envelope = parsed.data;
	if ("cancel" in envelope) {
		if (active?.id === envelope.cancel) active.controller.abort();
		return;
	}
	const { id, request } = envelope;
	if (active) {
		notify({ id, failed: true });
		return;
	}
	const controller = new AbortController();
	active = { id, controller };
	void perform(id, request, controller.signal)
		.then(
			(value) => notify({ id, value }),
			() => notify({ id, failed: true }),
		)
		.finally(() => {
			active = undefined;
		});
});
notify({ ready: true });
