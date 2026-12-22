import { isDeepStrictEqual } from "node:util";
import { measureFirstRead, type RequestUsage } from "./cache";
import type { CodexSession } from "./codex";

export type Harness = "codex" | "claude" | "antigravity";
export type Capability =
	| "history"
	| "tools"
	| "cache"
	| "continue"
	| "restart"
	| "pair"
	| "inFlight"
	| "preCompact"
	| "readOnly"
	| "toolSubset";
type Finding = "verified" | "unknown" | "unsupported" | "miss";
export interface ForkConfiguration {
	harness: Harness;
	version: string;
	model: string;
	effort: string;
	route: string;
	path: string;
	// 由宿主从实际启动配置取得，不能从调用者的分身请求读取。
	tools: string;
	policy: string;
	system: string;
}
export const measuredCodex: Readonly<ForkConfiguration> = Object.freeze({
	harness: "codex",
	version: "0.172.0",
	model: "gpt-6.3-astra",
	effort: "xhigh",
	route: "chatgpt/openai/standard",
	path: "app-server/ephemeral/lastTurnId",
	tools: "builtin+fixture_read",
	policy: "workspaceWrite/on-request",
	system: "isolated-default/no-plugins/no-apps",
});
export const builtInCodex: Readonly<ForkConfiguration> = Object.freeze({ ...measuredCodex, tools: "builtin" });
export function queryHotFork(config: ForkConfiguration) {
	const findings: Record<Capability, Finding> = {
		history: "unknown",
		tools: "unknown",
		cache: "unknown",
		continue: "unknown",
		restart: "unknown",
		pair: "unknown",
		inFlight: "unknown",
		preCompact: "unknown",
		readOnly: "unknown",
		toolSubset: "unknown",
	};
	const builtin = isDeepStrictEqual(config, builtInCodex);
	if (builtin || isDeepStrictEqual(config, measuredCodex)) {
		findings.history = findings.tools = findings.cache = findings.continue = "verified";
		findings.restart = "unsupported";
		if (builtin) findings.readOnly = "verified";
		return {
			findings,
			evidence: builtin ? "hot-fork-codex-0.172.0-builtin.jsonl" : "hot-fork-codex-0.172.0.jsonl",
			readOnlyEvidence: builtin ? "hot-fork-codex-0.172.0-readonly.jsonl" : null,
			reason: null,
		};
	}
	if (
		config.harness === "claude" &&
		config.version === "2.1.331" &&
		config.model === "claude-sonnet-4-6" &&
		config.route === "loopback" &&
		config.path === "resume/fork-session" &&
		config.system === "bare" &&
		config.tools === "Read" &&
		config.policy === "allowedTools:Read" &&
		config.effort === "default"
	) {
		findings.history = findings.tools = findings.continue = "verified";
		return { findings, evidence: "verify-claude-hot-fork-loopback.mjs", reason: "回环服务不能证明订阅首请求热读" };
	}
	if (
		config.harness === "antigravity" &&
		config.version === "1.6.2" &&
		config.model === "gemini-4-neon-xhigh" &&
		config.path === "stream-json/acp" &&
		config.route === "google/subscription" &&
		config.effort === "xhigh" &&
		config.policy === "default" &&
		config.system === "isolated-default" &&
		config.tools === "builtin"
	) {
		return { findings, evidence: "hot-fork-agy-1.6.2.jsonl", reason: "ACP 首请求零读取，父历史回读缺证" };
	}
	return {
		findings,
		evidence: null,
		reason:
			config.harness === "claude"
				? "当前配置缺少双向父热对照及首请求证据"
				: "未校准该版本、模型、路由、工具或启动配置",
	};
}

export interface ParentObservation {
	config: ForkConfiguration;
	session: CodexSession;
	turnId: string;
	generation: number;
	lastRequest: RequestUsage;
	cacheExpiresAt: number;
	hostInstance: string;
}
export function requireMeasuredParent(parent: ParentObservation, requested: Capability[]) {
	const capability = queryHotFork(parent.config);
	if (capability.reason) throw new Error(capability.reason);
	for (const feature of requested)
		if (capability.findings[feature] !== "verified") throw new Error(`能力未通过验证 ${feature}`);
	const s = parent.session;
	if (
		!parent.turnId ||
		!parent.hostInstance ||
		!Number.isSafeInteger(parent.generation) ||
		parent.generation < 0 ||
		s.model !== parent.config.model ||
		s.modelProvider !== "openai" ||
		s.reasoningEffort !== parent.config.effort ||
		s.serviceTier !== null ||
		s.approvalPolicy !== "on-request" ||
		s.sandbox.type !== "workspaceWrite" ||
		s.activePermissionProfile !== null
	)
		throw new Error("父会话有效配置与实测配置不一致");
	if (!Number.isFinite(parent.cacheExpiresAt) || parent.cacheExpiresAt <= Date.now())
		throw new Error("父缓存已过期或缺少时间证据");
	const input = parent.lastRequest.inputTokens;
	if (input < 46000 || input > 47000 || measureFirstRead(parent.lastRequest, 14326, input).coverage < 0.9)
		throw new Error("父输入规模或最近自然热读不满足实测条件");
}
