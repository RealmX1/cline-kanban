import { isDeepStrictEqual } from "node:util";
import { measureFirstRead, type RequestUsage } from "./cache";
import type { CodexSession } from "./codex";
import { HotForkRejection } from "./rejection";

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
	/** 受管控制连接实测的模型计量来源，旧调用方可只查原校准配置。 */
	protocol?: "token_usage_record.model" | "turn_context.model";
	model: string;
	effort: string;
	route: string;
	path: string;
	// 由宿主从实际启动配置取得，不能从调用者的分身请求读取。
	tools: string;
	/** 从已连接的官方应用目录计算。每次使用前须与实际子线程重新比对。 */
	toolDeclaration?: string;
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
// 样本只保存工具名集合的摘要。当前目录变化需补充同一父历史的自然上界和实时声明核对。
export const nativeTaskCodex: Readonly<ForkConfiguration> = Object.freeze({
	...taskCodex,
	system: "kanban-remote-tui/task-guidance",
	tools: "builtin+codex_tui+codex_apps/fe4b9091e223fb998194a2e2497cf786dc2b760be9a81748435db46ec2e5e3a2",
});
// 校准记录带版本供溯源。受管准入依据控制端观测出的计量协议、工具和生效配置。
export const managedApplications: Readonly<ForkConfiguration> = Object.freeze({
	...nativeTaskCodex,
	version: "0.180.0",
	toolDeclaration: "33eb3f6739ca2968481d1840930e5f9cea668d44e80f4954b5698ff25dfc7882",
	protocol: "token_usage_record.model",
	tools: "builtin+codex_tui+codex_apps/5e408413125aa18ceed8346da9bf784565c482357a91db2e707155e9ba4973e3",
});
interface Calibration {
	config: Readonly<ForkConfiguration>;
	file: string;
	upper: number;
	managed: boolean;
	additional?: string[];
}
const observations: Calibration[] = [
	{ config: managedApplications, file: "hot-fork-codex-managed-apps.jsonl", upper: 12471, managed: true },
	{ config: measuredCodex, file: "hot-fork-codex-0.172.0.jsonl", upper: 14326, managed: false },
	{ config: builtInCodex, file: "hot-fork-codex-0.172.0-builtin.jsonl", upper: 14326, managed: false },
	{ config: managedCodex, file: "hot-fork-codex-0.172.0-managed.jsonl", upper: 13376, managed: true },
	{ config: taskCodex, file: "hot-fork-codex-0.172.0-task.jsonl", upper: 14313, managed: true },
	{
		config: nativeTaskCodex,
		file: "hot-fork-codex-0.172.0-native.jsonl",
		upper: 14883,
		managed: true,
		additional: ["hot-fork-codex-0.172.0-starting.jsonl", "hot-fork-codex-0.172.0-controls.jsonl"],
	},
];
// 版本只标识实测来源。受管宿主从当前连接核验协议、模型来源和同一套有效配置。
// 没有运行时观测的旧配置查询只能引用原样本，不按版本大小推断兼容性。
function matchConfiguration(config: ForkConfiguration) {
	const apps = /^builtin\+codex_tui\+codex_apps\/[a-f0-9]{64}$/u.test(config.tools);
	if (
		apps
			? !config.toolDeclaration || !/^[a-f0-9]{64}$/u.test(config.toolDeclaration)
			: config.toolDeclaration !== undefined
	)
		return;
	const direct = observations.find((row) => isDeepStrictEqual(row.config, config));
	if (direct) return { row: direct, dynamic: false };
	if (
		!/^\d+\.\d+\.\d+$/u.test(config.version) ||
		!(config.protocol === "turn_context.model" || config.protocol === "token_usage_record.model")
	)
		return;
	// 请求模型可来自两种独立核验过的计量格式。目录来自远端，不能由本地转录格式推断。
	const { version: _version, protocol: _protocol, toolDeclaration, ...actual } = config;
	const candidates = observations.filter((row) => {
		if (!row.managed) return false;
		const { version: _sample, protocol: _meter, toolDeclaration: _schema, ...profile } = row.config;
		return isDeepStrictEqual({ ...actual, tools: profile.tools }, profile);
	});
	const exact = candidates.find(
		(row) => row.config.tools === actual.tools && row.config.toolDeclaration === toolDeclaration,
	);
	if (exact) return { row: exact, dynamic: false };
	if (!apps) return;
	const row = candidates.find((x) => x.config === nativeTaskCodex);
	if (row) return { row, dynamic: true };
}
// 原生捕获、工具、续接和订阅缓存各自归因。下列观测不具备热启动资格。
const bareClaude: ForkConfiguration = {
	harness: "claude",
	version: "2.1.331",
	model: "claude-sonnet-4-6",
	route: "loopback",
	path: "resume/fork-session",
	system: "bare",
	tools: "bare-default/d359e8c3f7f10d4e975752eed7fb7d159f370ae6d848562ca8b138c86364fb24",
	policy: "default",
	effort: "default",
};
const gemini: ForkConfiguration = {
	harness: "antigravity",
	version: "1.6.7",
	model: "gemini-4-neon-xhigh",
	path: "stream-json/no-server/acp",
	route: "google/subscription",
	effort: "xhigh",
	policy: "default",
	system: "isolated-default",
	tools: "builtin",
};
const claudeProof = { history: "verified", tools: "verified", continue: "verified" } as const;
const isolatedObservations: {
	config: ForkConfiguration;
	verified: Partial<Record<Capability, Finding>>;
	evidence: string;
	reason: string;
}[] = [
	...[
		bareClaude,
		{ ...bareClaude, tools: "Read", policy: "allowedTools:Read" },
		{
			...bareClaude,
			tools: "Read/d2f5bc36d48b9df3bb93655340d1fb3a927c8621ad77f77cc05d7ed3ddd09238",
			policy: "allowedTools:Read",
		},
		{ ...bareClaude, path: "sdk/forkSession" },
	].map((config) => ({
		config,
		verified: config.path === "sdk/forkSession" ? { ...claudeProof, pair: "verified" as const } : claudeProof,
		evidence: "hot-fork-claude-isolated.jsonl",
		reason: "回环服务不能证明订阅首请求热读",
	})),
	{
		config: gemini,
		verified: { history: "verified", cache: "miss" },
		evidence: "hot-fork-agy-1.6.7.jsonl",
		reason: "ACP 子会话已召回父标记，但首请求缓存读取为零",
	},
	{
		config: { ...gemini, version: "1.6.2", path: "stream-json/acp" },
		verified: {},
		evidence: "hot-fork-agy-1.6.2.jsonl",
		reason: "ACP 首请求零读取，父历史回读缺证",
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
	const match = matchConfiguration(config);
	if (match) {
		const { row: matched, dynamic } = match;
		const { file, config: profile, upper, managed } = matched;
		findings.history = findings.tools = findings.cache = findings.continue = "verified";
		findings.restart = "unsupported";
		// 仅指两次直接 fork 在同一已闭合边界上完成。两次热读各自计量。
		if (profile === taskCodex && config.protocol) findings.pair = "verified";
		if (profile === builtInCodex) findings.readOnly = "verified";
		return {
			findings,
			calibration: { upper, managed, measuredVersion: profile.version, requiresNaturalUpper: dynamic },
			pairedCache: "unknown" as const,
			evidence: file,
			additionalEvidence:
				findings.pair === "verified"
					? [...(matched.additional ?? []), "hot-fork-codex-boundaries-compat.jsonl"]
					: (matched.additional ?? []),
			readOnlyEvidence: profile === builtInCodex ? "hot-fork-codex-0.172.0-readonly.jsonl" : null,
			reason: null,
		};
	}
	const observation = isolatedObservations.find((row) => isDeepStrictEqual(config, row.config));
	if (observation) {
		Object.assign(findings, observation.verified);
		return { findings, evidence: observation.evidence, reason: observation.reason };
	}
	return {
		findings,
		evidence: null,
		reason:
			config.harness === "claude"
				? "当前配置缺少双向父热对照及首请求证据"
				: "未校准该计量协议、模型、路由、工具或启动配置",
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
	responseId?: string;
	transcriptDigest?: string;
	autoCompactTokenLimit?: number;
	priorInputUpper?: number;
	guidanceBytes?: number;
}
// 已校准模型的原生计量窗口是标称值的 95%。两档窗口的回环都在标称值
// 90% 附近强制压缩，即使显式提高子阈值也不能越过。仅用于保持首发热读。
export function assertFirstTurnRoom(parent: ParentObservation, textBytes = 0) {
	if (!parent.config.protocol || !parent.contextWindow) return;
	const tokens = parent.lastRequest.inputTokens + parent.lastRequest.outputTokens;
	const observedTrigger = Math.floor((parent.contextWindow * 90) / 95);
	if (tokens + textBytes >= observedTrigger)
		throw new HotForkRejection("window_too_small", "父末请求与新增输入会触及原生自动压缩的实测安全边界");
}
export function requireMeasuredParent(parent: ParentObservation, requested: Capability[]) {
	const capability = queryHotFork(parent.config);
	if (capability.reason || !capability.calibration) throw new Error(capability.reason ?? "缺少校准数据");
	const { managed, requiresNaturalUpper } = capability.calibration;
	for (const feature of requested)
		if (capability.findings[feature] !== "verified") throw new Error(`能力未通过验证 ${feature}`);
	if (requested.includes("pair") && requested.includes("cache")) throw new Error("缺少两路同时首读命中的订阅对照");
	if (requested.includes("pair") && (!parent.responseId || !parent.transcriptDigest))
		throw new Error("缺少可核验的同源边界");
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
			(!parent.contextWindow ||
				!Number.isSafeInteger(parent.contextWindow) ||
				!Number.isSafeInteger(parent.lastTurnRequestCount) ||
				!parent.lastTurnRequestCount ||
				parent.lastTurnRequestCount < 1 ||
				parent.contextWindow < parent.lastRequest.inputTokens + parent.lastRequest.outputTokens + 8192)) ||
		s.activePermissionProfile !== null
	)
		throw new Error("父会话有效配置与实测配置不一致");
	if (
		!Number.isFinite(parent.cacheExpiresAt) ||
		parent.cacheExpiresAt <= Date.now() ||
		(parent.lastUsageAt !== undefined &&
			(!Number.isSafeInteger(parent.lastUsageAt) ||
				parent.lastUsageAt > Date.now() ||
				parent.lastUsageAt + hotForkObservationWindowMs <= Date.now()))
	)
		throw new HotForkRejection("cache_expired");
	if (
		requiresNaturalUpper &&
		(!parent.priorInputUpper || !Number.isSafeInteger(parent.priorInputUpper) || parent.priorInputUpper <= 0)
	)
		throw new HotForkRejection("parent_cache_unverified", "官方工具目录已变化，缺少本代同声明的独立请求上界");
	// 任务指导是可变的。以无任务指导样本加上实际 UTF-8 字节数作保守上界，避免仅公共提示命中就认定历史热读。
	const familyUpper = parent.config.toolDeclaration ? 14883 : 13376;
	const guidanceUpper = managed && parent.guidanceBytes ? familyUpper + parent.guidanceBytes : 0;
	const upper = Math.max(
		capability.calibration.upper,
		guidanceUpper,
		requiresNaturalUpper ? (parent.priorInputUpper ?? 0) : 0,
	);
	assertFirstTurnRoom(parent);
	const input = parent.lastRequest.inputTokens;
	if (input <= upper || measureFirstRead(parent.lastRequest, upper, input).coverage < 0.9)
		throw new HotForkRejection("parent_cache_unverified");
	return { ...capability, calibration: { ...capability.calibration, upper } };
}
