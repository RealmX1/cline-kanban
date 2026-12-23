import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReflectionApprovals } from "../../../src/self-reflection/approvals";
import { ReflectionStore } from "../../../src/self-reflection/store";
import { createTempDir } from "../../utilities/temp-dir";
import { pilot, prepareWorkspace, request, scope } from "./fixture";

let temp: ReturnType<typeof createTempDir>;
beforeEach(() => {
	temp = createTempDir("reflection-private-");
	vi.stubEnv("HOME", temp.path);
	prepareWorkspace();
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	temp.cleanup();
});

const command = "item/commandExecution/requestApproval";
function setup() {
	const controller = new AbortController();
	const source = request(new ReflectionStore(scope)).source;
	const broker = new ReflectionApprovals();
	const params = {
		threadId: "child",
		turnId: "child-turn",
		itemId: "shell",
		startedAtMs: Date.now(),
		command: "pwd",
		cwd: "/fixture",
	};
	const send = (extra: Record<string, unknown> = {}) =>
		broker.ask(source, command, { ...params, ...extra }, controller.signal);
	return { controller, source, broker, send };
}
describe("独立的分身命令审批", () => {
	it("一次性请求不落父会话，跨项目和旧决定无效，itemId 相同也不会代替另一项授权", async () => {
		const { broker, send } = setup();
		const first = send({ approvalId: "first" }),
			second = send({ approvalId: "second" });
		const [a, b] = broker.list(scope);
		expect(a.id).not.toEqual(b.id);
		expect(broker.list("other")).toEqual([]);
		expect(broker.decide("other", a.id, true)).toBe(false);
		expect(broker.decide(scope, b.id, false)).toBe(true);
		expect(broker.decide(scope, a.id, true)).toBe(true);
		expect(broker.decide(scope, a.id, true)).toBe(false);
		expect(await first).toEqual({ decision: "accept" });
		expect(await second).toEqual({ decision: "decline" });
		expect(broker.list(scope)).toEqual([]);
	});
	it("Stop、超时及审批返回与取消同刻均不再授权", async () => {
		vi.useFakeTimers();
		const { controller, broker, send } = setup();
		const delayed = send();
		vi.advanceTimersByTime(90000);
		expect(await delayed).toEqual({ decision: "decline" });
		expect(broker.list(scope)).toEqual([]);
		const target = setup(),
			a = target.send(),
			b = target.send();
		target.broker.decide(scope, target.broker.list(scope)[0].id, true);
		target.controller.abort();
		expect(await Promise.all([a, b])).toEqual([{ decision: "decline" }, { decision: "decline" }]);
		expect(target.broker.list(scope)).toEqual([]);
		controller.abort();
		await expect(send()).rejects.toThrow();
	});
	it("保留命令的完整换行和缩进", async () => {
		const { broker, send } = setup();
		const command = "pwd\n\tls";
		const pending = send({ command });
		const [item] = broker.list(scope);
		expect(item.command).toBe(command);
		expect(broker.decide(scope, item.id, true)).toBe(true);
		expect(await pending).toEqual({ decision: "accept" });
	});
	it("不授予未展示的文件、网络、策略或会话权限", async () => {
		const { broker, controller, source, send } = setup();
		for (const overrides of [
			{ additionalPermissions: {} },
			{ kind: "humanCommand" },
			{ availableDecisions: ["acceptForSession"] },
			{ threadId: "parent" },
			{ command: "pwd\rls" },
			{ networkApprovalContext: {} },
		])
			await expect(send(overrides)).rejects.toThrow();
		expect(await broker.ask(source, "item/fileChange/requestApproval", {}, controller.signal)).toEqual({
			decision: "decline",
		});
		expect(await broker.ask(source, "item/permissions/requestApproval", {}, controller.signal)).toEqual({
			permissions: {},
			scope: "turn",
		});
		expect(broker.list(scope)).toEqual([]);
	});
	it("抽样种子独立于报告 ID，重启与调整预算后不变", () => {
		prepareWorkspace("other");
		const store = new ReflectionStore(scope),
			other = new ReflectionStore("other");
		store.configure(0, pilot);
		other.configure(0, pilot);
		const seed = store.samplingSeed();
		expect(JSON.stringify(store.status())).not.toContain(seed);
		expect(other.samplingSeed()).not.toBe(seed);
		store.configure(1, { ...pilot, mode: "off" });
		expect(new ReflectionStore(scope).samplingSeed()).toBe(seed);
	});
});
