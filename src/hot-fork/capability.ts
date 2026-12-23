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
export const managedCodex: Readonly<ForkConfiguration> = Object.freeze({
	...builtInCodex,
	tools: "builtin+codex_tui",
	policy: "dangerFullAccess/never",
	system: "kanban-remote-tui/default/no-plugins/no-apps",
});
export const taskCodex: Readonly<ForkConfiguration> = Object.freeze({
	...managedCodex,
	system: "kanban-remote-tui/task-guidance/no-plugins/no-apps",
});
// 只记录工具名集合的 SHA-256，不保存应用原文、账号或资源。目录变化必须重新校准。
export const nativeTaskCodex: Readonly<ForkConfiguration> = Object.freeze({
	...taskCodex,
	system: "kanban-remote-tui/task-guidance",
	tools: "builtin+codex_tui+codex_apps/fe4b9091e223fb998194a2e2497cf786dc2b760be9a81748435db46ec2e5e3a2",
});
const observations = [
	{ config: measuredCodex, file: "", upper: 14326, minInput: 46000, maxInput: 47000, managed: false, toolTurn: false },
	{
		config: builtInCodex,
		file: "-builtin",
		upper: 14326,
		minInput: 46000,
		maxInput: 47000,
		managed: false,
		toolTurn: false,
	},
	{
		config: managedCodex,
		file: "-managed",
		upper: 13376,
		minInput: 41000,
		maxInput: 42000,
		managed: true,
		toolTurn: false,
	},
	{ config: taskCodex, file: "-task", upper: 14313, minInput: 42000, maxInput: 43000, managed: true, toolTurn: false },
	{
		config: nativeTaskCodex,
		file: "-native",
		upper: 14883,
		minInput: 29118,
		maxInput: 59781,
		managed: true,
		toolTurn: true,
	},
];
// 60 秒是保守调用上限，不是供应商过期承诺；55 分钟未通过对照。
export const hotForkObservationWindowMs = 60_000;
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
	const matched = observations.find((row) => isDeepStrictEqual(config, row.config));
	if (matched) {
		const { file, config: profile, ...calibration } = matched;
		findings.history = findings.tools = findings.cache = findings.continue = "verified";
		findings.restart = "unsupported";
		if (profile === builtInCodex) findings.readOnly = "verified";
		return {
			findings,
			calibration,
			evidence: `hot-fork-codex-0.172.0${file}.jsonl`,
			additionalEvidence:
				profile === nativeTaskCodex
					? ["hot-fork-codex-0.172.0-starting.jsonl", "hot-fork-codex-0.172.0-controls.jsonl"]
					: [],
			readOnlyEvidence: profile === builtInCodex ? "hot-fork-codex-0.172.0-readonly.jsonl" : null,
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
	contextWindow?: number;
	lastUsageAt?: number;
	lastTurnRequestCount?: number;
}
export function requireMeasuredParent(parent: ParentObservation, requested: Capability[]) {
	const capability = queryHotFork(parent.config);
	if (capability.reason || !capability.calibration) throw new Error(capability.reason ?? "缺少校准数据");
	const { managed, minInput, maxInput, upper } = capability.calibration;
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
		s.serviceTier !== (managed ? "default" : null) ||
		s.approvalPolicy !== (managed ? "never" : "on-request") ||
		s.sandbox.type !== (managed ? "dangerFullAccess" : "workspaceWrite") ||
		s.approvalsReviewer !== "user" ||
		s.disabledPluginIds.length !== 0 ||
		(managed &&
			(parent.generation !== 0 ||
				!parent.contextWindow ||
				!Number.isSafeInteger(parent.contextWindow) ||
				parent.lastTurnRequestCount !== (capability.calibration.toolTurn ? 2 : 1) ||
				parent.contextWindow < parent.lastRequest.inputTokens + 8192)) ||
		s.activePermissionProfile !== null
	)
		throw new Error("父会话有效配置与实测配置不一致");
	if (!Number.isFinite(parent.cacheExpiresAt) || parent.cacheExpiresAt <= Date.now())
		throw new Error("父缓存已过期或缺少时间证据");
	const input = parent.lastRequest.inputTokens;
	if (input < minInput || input > maxInput || measureFirstRead(parent.lastRequest, upper, input).coverage < 0.9)
		throw new Error("父输入规模或最近自然热读不满足实测条件");
	return capability;
}
