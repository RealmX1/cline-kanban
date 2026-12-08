import { spawn } from "node:child_process";
import {
	type IssuedPeerKanbanInstanceAccessGrantSummary,
	isPeerKanbanInstanceIngressListenerTlsEnabled,
	type LocalKanbanInstancePeerAccessOverviewResponse,
	type PairedPeerKanbanInstanceSummary,
	type PeerKanbanInstanceAccessPermissionLevel,
	type PeerKanbanInstanceIngressHandshakeResponse,
	type PeerKanbanInstanceIngressListenerSettings,
	peerKanbanInstanceIngressListenerSettingsSchema,
} from "../core/peer-kanban-instance-access-contract";
import { normalizePeerKanbanInstanceIngressBaseUrl } from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import type { PairedPeerKanbanInstanceCheckResult } from "../peer-kanban-instance-access/peer-kanban-instance-access-local-administration";

export const PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE =
	"跨实例 grant 本质是单向的（仅控制「所属实例 → 来访实例」方向，不改动反向授权）。若用户未明确说明本次是单向授权还是双向授权（例如只说「把 A 和 B 的权限设为最高」），或指定了单向却未明确是谁向谁授予该档位权限，Agent 执行签发或改权前必须先向用户再次确认：1）单向还是双向；2）若为单向，明确哪一台实例向哪一台实例授予该档位权限；3）如需跨实例建卡或认领，是否同时调整实例级开关 --accepts-new-tasks / --releases-tasks（影响该实例所有已配对设备）。确认需要双向时，优先使用同级快捷入口 `kanban instance grant set-bidirectional-permission`（或 `pair-bidirectional`），并用 `kanban instance grant status` 核验两端对称。";

export const PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT = [
	"",
	"【单向 / 双向说明与 Agent 执行前确认规则】",
	`- ${PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE}`,
	"- 安全边界：对端入口（peer ingress HTTP）绝不开放 grant 管理接口；一步自动同步两端须经带外管理通道 --peer-ssh <ssh-target> 执行，未提供 --peer-ssh 时绝不单边静默修改并报成功。",
].join("\n");

const SAFE_GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const SAFE_SSH_TARGET_PATTERN = /^[A-Za-z0-9._:@[\]-]{1,255}$/u;
const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 25_000;
const MAXIMUM_SSH_OUTPUT_BYTES = 1024 * 1024;

export interface BidirectionalGrantLocalAdapter {
	getLocalInstanceOverview: () => Promise<LocalKanbanInstancePeerAccessOverviewResponse>;
	listGrants: () => Promise<IssuedPeerKanbanInstanceAccessGrantSummary[]>;
	listPairedPeers: () => Promise<PairedPeerKanbanInstanceSummary[]>;
	checkPairedPeer: (instance: string) => Promise<{
		peer: PairedPeerKanbanInstanceSummary;
		check: PairedPeerKanbanInstanceCheckResult;
	}>;
	issueGrant: (input: {
		accessorDisplayName: string;
		permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
	}) => Promise<{ grant: IssuedPeerKanbanInstanceAccessGrantSummary; pairingCode: string }>;
	setGrantPermissionLevel: (input: {
		grantId: string;
		permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
	}) => Promise<{ grant: IssuedPeerKanbanInstanceAccessGrantSummary }>;
	revokeGrant: (input: { grantId: string }) => Promise<{ grant: IssuedPeerKanbanInstanceAccessGrantSummary }>;
	pairWithOwningInstance: (input: { ingressBaseUrl: string; pairingCode: string }) => Promise<{
		peer: PairedPeerKanbanInstanceSummary;
		handshake: PeerKanbanInstanceIngressHandshakeResponse;
	}>;
	updateLocalInstanceSettings: (patch: {
		acceptsNewTasksFromPeerInstances?: boolean;
		releasesTasksToPeerInstances?: boolean;
	}) => Promise<LocalKanbanInstancePeerAccessOverviewResponse>;
}

export interface RemoteKanbanSshExecutionResult {
	ok: boolean;
	parsedJson: Record<string, unknown> | null;
	stdout: string;
	stderr: string;
	exitCode: number;
}

export type RemoteKanbanSshCommandRunner = (input: {
	peerSsh: string;
	peerKanbanBin?: string;
	args: readonly string[];
	stdinText?: string;
}) => Promise<RemoteKanbanSshExecutionResult>;

export function validatePeerSshTarget(rawTarget: string): string {
	const trimmed = rawTarget.trim();
	if (!trimmed) {
		throw new Error("--peer-ssh 不能为空，请提供 SSH 目标（例如 user@100.x.y.z 或 ~/.ssh/config 主机别名）。");
	}
	if (trimmed.startsWith("-")) {
		throw new Error("--peer-ssh 不能以 '-' 开头，请只提供 SSH 主机或 user@host 目标。");
	}
	if (/[\s\r\n\0]/u.test(trimmed)) {
		throw new Error("--peer-ssh 不能包含空白或控制字符。");
	}
	if (!SAFE_SSH_TARGET_PATTERN.test(trimmed)) {
		throw new Error("--peer-ssh 包含非法字符，仅允许主机名、IP、user@host 或 ~/.ssh/config 别名字符。");
	}
	return trimmed;
}

export function validateSafeGrantIdForRemoteCommand(grantId: string): string {
	const trimmed = grantId.trim();
	if (!SAFE_GRANT_ID_PATTERN.test(trimmed)) {
		throw new Error(`grantId 格式不合法，无法安全拼装远端命令：${grantId}`);
	}
	return trimmed;
}

export function validatePeerKanbanBin(rawBin: string): string {
	const trimmed = rawBin.trim();
	if (!trimmed) {
		throw new Error("--peer-kanban-bin 不能为空。");
	}
	if (/[\r\n\0]/u.test(trimmed)) {
		throw new Error("--peer-kanban-bin 不能包含换行或控制字符。");
	}
	return trimmed;
}

export function posixSingleQuote(value: string): string {
	return `'${value.replace(/'/gu, "'\\''")}'`;
}

// 将整个远端脚本显式包裹在不含内嵌单引号的 `/bin/sh -c '...' sh ...` 中：
// 1）兼容 csh / tcsh / fish / zsh 等任意远端登录 shell，避免 zsh 无匹配通配符触发 NOMATCH 报错；
// 2）所有探测步骤强制重定向 </dev/null，防止登录脚本或子探测读取/消费经 stdin 传入的明文配对码；
// 3）定位可执行文件后将 dirname "$KANBAN_BIN" 与 node 目录补进 PATH，避免 `#!/usr/bin/env node` 报 exit 127。
export function buildRemoteKanbanInvocationScript(remoteKanbanArgs: readonly string[], peerKanbanBin?: string): string {
	const quotedArgs = remoteKanbanArgs.map(posixSingleQuote).join(" ");
	if (peerKanbanBin !== undefined) {
		const validatedBin = validatePeerKanbanBin(peerKanbanBin);
		const innerScript = [
			'KANBAN_BIN="$1"',
			"shift",
			'BIN_DIR="$(dirname "$KANBAN_BIN")"',
			'PATH="$BIN_DIR:$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"',
			'if ! command -v node </dev/null >/dev/null 2>&1 && [ -n "$SHELL" ]; then NODE_BIN="$("$SHELL" -lc "command -v node" </dev/null 2>/dev/null | tail -n 1 || true)"; if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then PATH="$(dirname "$NODE_BIN"):$PATH"; fi; fi',
			"export PATH",
			'exec "$KANBAN_BIN" "$@"',
		].join("; ");
		return `/bin/sh -c ${posixSingleQuote(innerScript)} sh ${posixSingleQuote(validatedBin)} ${quotedArgs}`;
	}
	const innerScript = [
		'KANBAN_BIN=""',
		'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin"',
		'if command -v kanban </dev/null >/dev/null 2>&1; then KANBAN_BIN="$(command -v kanban </dev/null)"; fi',
		'if [ -z "$KANBAN_BIN" ]; then for f in "$HOME/.cline/kanban/runtime-bound-cli-executables"/*/kanban; do if [ -x "$f" ] && { [ -z "$KANBAN_BIN" ] || [ "$f" -nt "$KANBAN_BIN" ]; }; then KANBAN_BIN="$f"; fi; done; fi',
		'if [ -z "$KANBAN_BIN" ] && [ -n "$SHELL" ]; then CANDIDATE="$("$SHELL" -lc "command -v kanban" </dev/null 2>/dev/null | tail -n 1 || true)"; if [ -n "$CANDIDATE" ] && [ -x "$CANDIDATE" ]; then KANBAN_BIN="$CANDIDATE"; fi; fi',
		'if [ -z "$KANBAN_BIN" ]; then for f in "$HOME/.local/share/pi-node"/*/bin/kanban; do if [ -x "$f" ] && { [ -z "$KANBAN_BIN" ] || [ "$f" -nt "$KANBAN_BIN" ]; }; then KANBAN_BIN="$f"; fi; done; fi',
		'if [ -z "$KANBAN_BIN" ]; then printf "%s\\n" "{\\"ok\\":false,\\"error\\":\\"远端未找到 kanban 可执行文件；请显式传入 --peer-kanban-bin <路径>。\\"}"; exit 127; fi',
		'BIN_DIR="$(dirname "$KANBAN_BIN")"',
		'PATH="$BIN_DIR:$PATH"',
		'if ! command -v node </dev/null >/dev/null 2>&1 && [ -n "$SHELL" ]; then NODE_BIN="$("$SHELL" -lc "command -v node" </dev/null 2>/dev/null | tail -n 1 || true)"; if [ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ]; then PATH="$(dirname "$NODE_BIN"):$PATH"; fi; fi',
		"export PATH",
		'exec "$KANBAN_BIN" "$@"',
	].join("; ");
	return `/bin/sh -c ${posixSingleQuote(innerScript)} sh ${quotedArgs}`;
}

export function shouldUseInteractiveSshMode(options: {
	isStdinTty: boolean;
	isInsideKanbanTaskAgentSession: boolean;
}): boolean {
	return options.isStdinTty && !options.isInsideKanbanTaskAgentSession;
}

export function buildSshCliArguments(input: {
	peerSsh: string;
	remoteScript: string;
	isInteractiveTty: boolean;
}): string[] {
	const target = validatePeerSshTarget(input.peerSsh);
	return [
		...(!input.isInteractiveTty ? ["-o", "BatchMode=yes"] : []),
		"-o",
		"ConnectTimeout=10",
		"--",
		target,
		input.remoteScript,
	];
}

function tryParseJsonObject(rawStdout: string): Record<string, unknown> | null {
	const trimmed = rawStdout.trim();
	if (!trimmed) return null;
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function runRemoteKanbanCommandViaSsh(input: {
	peerSsh: string;
	peerKanbanBin?: string;
	args: readonly string[];
	stdinText?: string;
	timeoutMs?: number;
	isInteractiveTty?: boolean;
}): Promise<RemoteKanbanSshExecutionResult> {
	const remoteScript = buildRemoteKanbanInvocationScript(input.args, input.peerKanbanBin);
	const defaultInteractive = shouldUseInteractiveSshMode({
		isStdinTty: Boolean(process.stdin.isTTY),
		isInsideKanbanTaskAgentSession: Boolean(
			process.env.KANBAN_TASK_ID || process.env.KANBAN_TASK_CONVERSATION_SESSION_ID,
		),
	});
	const sshArgs = buildSshCliArguments({
		peerSsh: input.peerSsh,
		remoteScript,
		isInteractiveTty: input.isInteractiveTty ?? defaultInteractive,
	});
	const timeoutMs = input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS;
	return await new Promise<RemoteKanbanSshExecutionResult>((resolve, reject) => {
		const child = spawn("ssh", sshArgs, { stdio: ["pipe", "pipe", "pipe"] });
		let stdoutBytes = 0;
		let stderrBytes = 0;
		const stdoutChunks: Buffer[] = [];
		const stderrChunks: Buffer[] = [];
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill("SIGKILL");
			reject(
				new Error(`通过 SSH（${input.peerSsh}）执行远端 kanban 命令超时（${Math.round(timeoutMs / 1000)} 秒）。`),
			);
		}, timeoutMs);

		// 若 ssh 早退（主机不可达、密钥拒绝），忽略 stdin 写入触发的 EPIPE，交给 close 事件统一回报错误。
		child.stdin.on("error", () => undefined);
		child.stdout.on("data", (chunk: Buffer) => {
			if (stdoutBytes < MAXIMUM_SSH_OUTPUT_BYTES) {
				const slice = chunk.subarray(0, MAXIMUM_SSH_OUTPUT_BYTES - stdoutBytes);
				stdoutChunks.push(slice);
				stdoutBytes += slice.length;
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderrBytes < MAXIMUM_SSH_OUTPUT_BYTES) {
				const slice = chunk.subarray(0, MAXIMUM_SSH_OUTPUT_BYTES - stderrBytes);
				stderrChunks.push(slice);
				stderrBytes += slice.length;
			}
		});
		child.once("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			reject(new Error(`无法启动 ssh 进程：${error.message}`));
		});
		child.once("close", (code) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const stdout = Buffer.concat(stdoutChunks).toString("utf8");
			const stderr = Buffer.concat(stderrChunks).toString("utf8");
			const parsedJson = tryParseJsonObject(stdout);
			const exitCode = code ?? 1;
			const ok = exitCode === 0 && parsedJson?.ok === true;
			resolve({ ok, parsedJson, stdout, stderr, exitCode });
		});

		if (input.stdinText !== undefined) {
			child.stdin.write(input.stdinText);
		}
		child.stdin.end();
	});
}

async function runRemoteSafely(
	remoteRunner: RemoteKanbanSshCommandRunner,
	input: Parameters<RemoteKanbanSshCommandRunner>[0],
): Promise<RemoteKanbanSshExecutionResult> {
	try {
		return await remoteRunner(input);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			ok: false,
			parsedJson: null,
			stdout: "",
			stderr: message,
			exitCode: 1,
		};
	}
}

function describeRemoteCommandFailure(
	peerSsh: string,
	actionLabel: string,
	result: RemoteKanbanSshExecutionResult,
): string {
	const jsonError = typeof result.parsedJson?.error === "string" ? result.parsedJson.error.trim() : "";
	if (jsonError) {
		return `在远端（${peerSsh}）执行「${actionLabel}」失败：${jsonError}`;
	}
	const stderrSnippet = result.stderr.trim().slice(0, 400);
	if (stderrSnippet) {
		return `在远端（${peerSsh}）执行「${actionLabel}」失败（exit ${result.exitCode}）：${stderrSnippet}`;
	}
	return `在远端（${peerSsh}）执行「${actionLabel}」失败（exit ${result.exitCode}，未返回合法 JSON 响应）。`;
}

function readRemoteOverviewIdentityAndSettings(
	result: RemoteKanbanSshExecutionResult,
	peerSsh: string,
): {
	persistentKanbanInstanceId: string;
	displayName: string;
	settings: {
		acceptsNewTasksFromPeerInstances: boolean;
		releasesTasksToPeerInstances: boolean;
		ingressListener: PeerKanbanInstanceIngressListenerSettings | null;
	};
	activeIngressListener: PeerKanbanInstanceIngressListenerSettings | null;
} {
	if (!result.ok || !result.parsedJson) {
		throw new Error(describeRemoteCommandFailure(peerSsh, "instance show", result));
	}
	const identity = result.parsedJson.identity as
		| { persistentKanbanInstanceId?: unknown; displayName?: unknown }
		| undefined;
	const settings = result.parsedJson.settings as
		| {
				acceptsNewTasksFromPeerInstances?: unknown;
				releasesTasksToPeerInstances?: unknown;
				ingressListener?: unknown;
		  }
		| undefined;
	if (
		typeof identity?.persistentKanbanInstanceId !== "string" ||
		typeof identity.displayName !== "string" ||
		!settings
	) {
		throw new Error(`远端（${peerSsh}）的 \`kanban instance show\` 响应缺少实例身份或设置字段。`);
	}
	const parseListener = (raw: unknown): PeerKanbanInstanceIngressListenerSettings | null => {
		const parsed = peerKanbanInstanceIngressListenerSettingsSchema.safeParse(raw);
		return parsed.success ? parsed.data : null;
	};
	const ingressListener = parseListener(settings.ingressListener);
	const hasExplicitActiveListenerField = Object.hasOwn(result.parsedJson, "activeIngressListenerInThisRuntimeProcess");
	const activeIngressListener = hasExplicitActiveListenerField
		? parseListener(result.parsedJson.activeIngressListenerInThisRuntimeProcess)
		: ingressListener;
	return {
		persistentKanbanInstanceId: identity.persistentKanbanInstanceId,
		displayName: identity.displayName,
		settings: {
			acceptsNewTasksFromPeerInstances: Boolean(settings.acceptsNewTasksFromPeerInstances),
			releasesTasksToPeerInstances: Boolean(settings.releasesTasksToPeerInstances),
			ingressListener,
		},
		activeIngressListener,
	};
}

function readRemotePeerList(result: RemoteKanbanSshExecutionResult): PairedPeerKanbanInstanceSummary[] | null {
	if (!result.ok || !result.parsedJson || !Array.isArray(result.parsedJson.peers)) {
		return null;
	}
	return result.parsedJson.peers.filter(
		(candidate): candidate is PairedPeerKanbanInstanceSummary =>
			typeof candidate === "object" &&
			candidate !== null &&
			typeof (candidate as { persistentKanbanInstanceId?: unknown }).persistentKanbanInstanceId === "string" &&
			typeof (candidate as { grantId?: unknown }).grantId === "string",
	);
}

function readRemotePeerCheckOutcome(result: RemoteKanbanSshExecutionResult): {
	reachable: boolean;
	failureKind: string | null;
	failureMessage: string | null;
	grantedPermissionLevel: PeerKanbanInstanceAccessPermissionLevel | null;
	acceptsNewTasksFromPeerInstances: boolean | null;
	releasesTasksToPeerInstances: boolean | null;
} | null {
	if (!result.ok || !result.parsedJson) return null;
	const check = result.parsedJson.check as
		| {
				reachable?: unknown;
				failureKind?: unknown;
				message?: unknown;
				handshake?: {
					grantedPermissionLevel?: unknown;
					acceptsNewTasksFromPeerInstances?: unknown;
					releasesTasksToPeerInstances?: unknown;
				};
		  }
		| undefined;
	if (!check || typeof check.reachable !== "boolean") return null;
	if (!check.reachable) {
		return {
			reachable: false,
			failureKind: typeof check.failureKind === "string" ? check.failureKind : "unreachable",
			failureMessage: typeof check.message === "string" ? check.message : "对端握手失败",
			grantedPermissionLevel: null,
			acceptsNewTasksFromPeerInstances: null,
			releasesTasksToPeerInstances: null,
		};
	}
	return {
		reachable: true,
		failureKind: null,
		failureMessage: null,
		grantedPermissionLevel:
			check.handshake?.grantedPermissionLevel === "read" ||
			check.handshake?.grantedPermissionLevel === "operate" ||
			check.handshake?.grantedPermissionLevel === "act_as_user"
				? check.handshake.grantedPermissionLevel
				: null,
		acceptsNewTasksFromPeerInstances:
			typeof check.handshake?.acceptsNewTasksFromPeerInstances === "boolean"
				? check.handshake.acceptsNewTasksFromPeerInstances
				: null,
		releasesTasksToPeerInstances:
			typeof check.handshake?.releasesTasksToPeerInstances === "boolean"
				? check.handshake.releasesTasksToPeerInstances
				: null,
	};
}

function buildSettingsFlagsForDisplay(input: { acceptsNewTasks?: boolean; releasesTasks?: boolean }): string[] {
	const flags: string[] = [];
	if (input.acceptsNewTasks !== undefined) {
		flags.push("--accepts-new-tasks", String(input.acceptsNewTasks));
	}
	if (input.releasesTasks !== undefined) {
		flags.push("--releases-tasks", String(input.releasesTasks));
	}
	return flags;
}

function isLoopbackOrWildcardListenerHost(host: string): boolean {
	const normalized = host.trim().toLowerCase();
	return (
		normalized === "localhost" ||
		normalized === "::1" ||
		normalized === "[::1]" ||
		normalized === "0.0.0.0" ||
		normalized === "::" ||
		normalized === "[::]" ||
		/^127\./u.test(normalized)
	);
}

function resolveReachableIngressBaseUrl(input: {
	explicitUrl?: string;
	listener: PeerKanbanInstanceIngressListenerSettings | null;
	activeListener: PeerKanbanInstanceIngressListenerSettings | null;
	instanceLabel: string;
	flagName: "--local-ingress-url" | "--peer-ingress-url";
}): string {
	if (!input.activeListener) {
		throw new Error(
			`${input.instanceLabel} 的对端入口当前未处于监听状态（activeIngressListenerInThisRuntimeProcess 为空）。请先在其上开启并确认入口监听正常（\`kanban instance show\`）。`,
		);
	}
	if (input.explicitUrl) {
		return normalizePeerKanbanInstanceIngressBaseUrl(input.explicitUrl);
	}
	if (!input.listener) {
		throw new Error(
			`${input.instanceLabel} 尚未配置对端入口。请先在其上执行 \`kanban instance settings --ingress-host <可达地址> --ingress-port <端口>\`，或显式传入 ${input.flagName} <url>。`,
		);
	}
	if (isLoopbackOrWildcardListenerHost(input.listener.host)) {
		throw new Error(
			`${input.instanceLabel} 的对端入口绑定在 ${input.listener.host}:${input.listener.port}，无法自动推导对端可达地址；请显式传入 ${input.flagName} <url>（例如 tailnet 或 SSH 转发地址）。`,
		);
	}
	const hostPart =
		input.listener.host.includes(":") && !input.listener.host.startsWith("[")
			? `[${input.listener.host}]`
			: input.listener.host;
	const scheme =
		isPeerKanbanInstanceIngressListenerTlsEnabled(input.activeListener) ||
		isPeerKanbanInstanceIngressListenerTlsEnabled(input.listener)
			? "https"
			: "http";
	return normalizePeerKanbanInstanceIngressBaseUrl(`${scheme}://${hostPart}:${input.listener.port}`);
}

function matchPairedPeerByNameOrId(
	peers: readonly PairedPeerKanbanInstanceSummary[],
	nameOrId: string,
): PairedPeerKanbanInstanceSummary {
	const wanted = nameOrId.trim();
	const byId = peers.find((peer) => peer.persistentKanbanInstanceId === wanted);
	if (byId) return byId;
	const byName = peers.filter((peer) => peer.displayName.toLowerCase() === wanted.toLowerCase());
	if (byName.length === 1 && byName[0]) return byName[0];
	if (byName.length > 1) {
		throw new Error(`有 ${byName.length} 个已配对实例都叫「${wanted}」，请改用持久实例 ID。`);
	}
	throw new Error(
		`本机未配对名为或 ID 为「${wanted}」的所属实例；用 \`kanban instance grant status\` 查看当前双向状态，或用 \`kanban instance grant pair-bidirectional\` 建立双向配对。`,
	);
}

function collectHandshakeVerificationMismatches(input: {
	directionLabel: string;
	handshake: {
		grantedPermissionLevel: PeerKanbanInstanceAccessPermissionLevel | null;
		acceptsNewTasksFromPeerInstances: boolean | null;
		releasesTasksToPeerInstances: boolean | null;
	};
	expectedPermissionLevel: PeerKanbanInstanceAccessPermissionLevel;
	expectedAcceptsNewTasks?: boolean;
	expectedReleasesTasks?: boolean;
}): string[] {
	const mismatches: string[] = [];
	if (input.handshake.grantedPermissionLevel !== input.expectedPermissionLevel) {
		mismatches.push(
			`${input.directionLabel} 权限档位实际为 ${input.handshake.grantedPermissionLevel ?? "未知"}（期望 ${input.expectedPermissionLevel}）`,
		);
	}
	if (
		input.expectedAcceptsNewTasks !== undefined &&
		input.handshake.acceptsNewTasksFromPeerInstances !== input.expectedAcceptsNewTasks
	) {
		mismatches.push(
			`${input.directionLabel} acceptsNewTasksFromPeerInstances 实际为 ${String(input.handshake.acceptsNewTasksFromPeerInstances)}（期望 ${String(input.expectedAcceptsNewTasks)}）`,
		);
	}
	if (
		input.expectedReleasesTasks !== undefined &&
		input.handshake.releasesTasksToPeerInstances !== input.expectedReleasesTasks
	) {
		mismatches.push(
			`${input.directionLabel} releasesTasksToPeerInstances 实际为 ${String(input.handshake.releasesTasksToPeerInstances)}（期望 ${String(input.expectedReleasesTasks)}）`,
		);
	}
	return mismatches;
}

export function buildUnidirectionalGrantDirectionalityMetadata(input: {
	action: "issue" | "set_permission";
	localIdentity: { persistentKanbanInstanceId: string; displayName: string } | null;
	grant: IssuedPeerKanbanInstanceAccessGrantSummary;
	pairedPeers?: readonly PairedPeerKanbanInstanceSummary[];
}) {
	const localLabel = input.localIdentity ? `${input.localIdentity.displayName}（本机）` : "本实例（所属实例）";
	const accessorLabel = input.grant.boundAccessorDisplayName ?? input.grant.accessorDisplayNameDeclaredAtIssue;
	const reversePeer = input.grant.boundAccessorPersistentKanbanInstanceId
		? ((input.pairedPeers ?? []).find(
				(peer) => peer.persistentKanbanInstanceId === input.grant.boundAccessorPersistentKanbanInstanceId,
			) ?? null)
		: null;
	const quotedReversePeerName = reversePeer ? posixSingleQuote(reversePeer.displayName) : null;
	return {
		scope: "unidirectional" as const,
		direction: "local_instance_grants_to_accessor" as const,
		owningInstance: input.localIdentity,
		accessorInstance: {
			persistentKanbanInstanceId: input.grant.boundAccessorPersistentKanbanInstanceId,
			displayName: accessorLabel,
		},
		doesNotModifyReverseDirection: true as const,
		effectSummary:
			input.action === "issue"
				? `仅签发了「${localLabel} → ${accessorLabel}」的单向 ${input.grant.permissionLevel} 权限；未建立或改动「${accessorLabel} → ${localLabel}」的反向权限。`
				: `仅调整了「${localLabel} → ${accessorLabel}」的单向权限为 ${input.grant.permissionLevel}；未改动「${accessorLabel} → ${localLabel}」的反向权限。`,
		reverseDirectionLocalRecord: reversePeer
			? {
					isPairedLocally: true as const,
					peerDisplayName: reversePeer.displayName,
					peerGrantId: reversePeer.grantId,
					note: `反向授权（${reversePeer.displayName} → 本机，grantId: ${reversePeer.grantId}）未被本命令修改；用 \`kanban instance grant status --instance ${quotedReversePeerName}\` 核对两端，或用 \`kanban instance grant set-bidirectional-permission --instance ${quotedReversePeerName} --permission ${input.grant.permissionLevel} --peer-ssh <user@host>\` 同步双向权限。`,
				}
			: {
					isPairedLocally: false as const,
					peerDisplayName: null,
					peerGrantId: null,
					note: "仅作用于「本机 → 来访实例」单向授权；若同时需要双向访问，请核对反向配对并使用 `kanban instance grant status` 确认两端状态。",
				},
		agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
	};
}

export async function inspectBidirectionalPeerGrantStatus(
	adapter: BidirectionalGrantLocalAdapter,
	options: { instance?: string } = {},
) {
	const [localOverview, grants, peers] = await Promise.all([
		adapter.getLocalInstanceOverview(),
		adapter.listGrants(),
		adapter.listPairedPeers(),
	]);
	const activeGrants = grants.filter((grant) => grant.revokedAtEpochMs === null);
	const unboundIssuedGrants = activeGrants.filter((grant) => grant.boundAccessorPersistentKanbanInstanceId === null);

	const activeGrantsByAccessorId = new Map<string, IssuedPeerKanbanInstanceAccessGrantSummary[]>();
	for (const grant of activeGrants) {
		const accessorId = grant.boundAccessorPersistentKanbanInstanceId;
		if (!accessorId) continue;
		const existing = activeGrantsByAccessorId.get(accessorId) ?? [];
		existing.push(grant);
		activeGrantsByAccessorId.set(accessorId, existing);
	}
	const pairedPeerById = new Map(peers.map((peer) => [peer.persistentKanbanInstanceId, peer] as const));
	const allPeerIds = [...new Set([...pairedPeerById.keys(), ...activeGrantsByAccessorId.keys()])];

	let filteredPeerIds = allPeerIds;
	if (options.instance) {
		const wanted = options.instance.trim();
		const wantedLower = wanted.toLowerCase();
		const exactId = allPeerIds.find((id) => id === wanted);
		if (exactId) {
			filteredPeerIds = [exactId];
		} else {
			const matchedByName = allPeerIds.filter((peerId) => {
				const peer = pairedPeerById.get(peerId);
				const localGrants = activeGrantsByAccessorId.get(peerId) ?? [];
				const candidateNames = [
					peer?.displayName,
					...localGrants.flatMap((grant) => [
						grant.boundAccessorDisplayName,
						grant.accessorDisplayNameDeclaredAtIssue,
					]),
				].filter((name): name is string => typeof name === "string" && name.length > 0);
				return candidateNames.some((name) => name.toLowerCase() === wantedLower);
			});
			if (matchedByName.length === 0) {
				throw new Error(`没有名为或 ID 为「${wanted}」的已配对或已授权实例。`);
			}
			if (matchedByName.length > 1) {
				throw new Error(`有 ${matchedByName.length} 个实例都匹配名称「${wanted}」，请改用持久实例 ID。`);
			}
			filteredPeerIds = matchedByName;
		}
	}

	const pairs = await Promise.all(
		filteredPeerIds.map(async (peerId) => {
			const pairedPeer = pairedPeerById.get(peerId) ?? null;
			const localGrants = activeGrantsByAccessorId.get(peerId) ?? [];
			const peerDisplayName =
				pairedPeer?.displayName ??
				localGrants[0]?.boundAccessorDisplayName ??
				localGrants[0]?.accessorDisplayNameDeclaredAtIssue ??
				peerId;

			const checkOutcome = pairedPeer ? await adapter.checkPairedPeer(peerId) : null;
			const localToPeerStatus =
				localGrants.length === 0
					? ("not_paired" as const)
					: localGrants.length === 1
						? ("paired" as const)
						: ("multiple_active_grants" as const);
			const localToPeerPermissionLevel = localGrants.length === 1 ? (localGrants[0]?.permissionLevel ?? null) : null;

			const peerToLocalStatus =
				!pairedPeer || !checkOutcome
					? ("not_paired" as const)
					: checkOutcome.check.reachable
						? ("reachable" as const)
						: checkOutcome.check.failureKind;
			const peerToLocalHandshake = checkOutcome?.check.reachable ? checkOutcome.check.handshake : null;
			const peerToLocalPermissionLevel = peerToLocalHandshake?.grantedPermissionLevel ?? null;

			let permissionSymmetry:
				| "symmetric"
				| "asymmetric"
				| "unidirectional_only"
				| "peer_access_denied"
				| "unknown_peer_unreachable"
				| "ambiguous_multiple_local_grants";
			let summary: string;

			if (localToPeerStatus === "multiple_active_grants") {
				permissionSymmetry = "ambiguous_multiple_local_grants";
				summary = `本机对「${peerDisplayName}」存在 ${localGrants.length} 条未撤销的活跃 grant，请清理多余授权或在调权时显式传 --local-grant-id。`;
			} else if (peerToLocalStatus === "access_denied") {
				permissionSymmetry = "peer_access_denied";
				summary = `「${peerDisplayName}」已拒绝或撤销授给本机的 grant（access_denied），当前不可访问；请用 \`kanban instance grant pair-bidirectional --peer-ssh <user@host> --permission <level>\` 重新配对修复。`;
			} else if (localToPeerStatus === "not_paired" || peerToLocalStatus === "not_paired") {
				permissionSymmetry = "unidirectional_only";
				summary =
					localToPeerStatus === "not_paired"
						? `仅单向：本机未签发给「${peerDisplayName}」，当前仅有「${peerDisplayName} → 本机」（${peerToLocalPermissionLevel ?? peerToLocalStatus}）。`
						: `仅单向：本机授给「${peerDisplayName}」为 ${localToPeerPermissionLevel}，但本机尚未配对访问「${peerDisplayName}」。`;
			} else if (peerToLocalPermissionLevel === null) {
				permissionSymmetry = "unknown_peer_unreachable";
				summary = `本机授给「${peerDisplayName}」为 ${localToPeerPermissionLevel}，但「${peerDisplayName}」当前无法握手核对（${peerToLocalStatus}）。`;
			} else if (localToPeerPermissionLevel === peerToLocalPermissionLevel) {
				permissionSymmetry = "symmetric";
				summary = `双向对称：「${localOverview.identity.displayName} ↔ ${peerDisplayName}」双方权限均为 ${localToPeerPermissionLevel}（本机侧基于未撤销绑定 grant 判断；若对端曾移除配对，可用 pair-bidirectional --dry-run --peer-ssh 核对远端）。`;
			} else {
				permissionSymmetry = "asymmetric";
				summary = `双向不对称：本机（${localOverview.identity.displayName}）授给「${peerDisplayName}」为 ${localToPeerPermissionLevel}，但「${peerDisplayName}」授给本机为 ${peerToLocalPermissionLevel}。`;
			}

			return {
				peerPersistentKanbanInstanceId: peerId,
				peerDisplayName,
				permissionSymmetry,
				summary,
				localToPeer: {
					direction: `${localOverview.identity.displayName} -> ${peerDisplayName}`,
					status: localToPeerStatus,
					permissionLevel: localToPeerPermissionLevel,
					activeGrants: localGrants.map((grant) => ({
						grantId: grant.grantId,
						permissionLevel: grant.permissionLevel,
						issuedAtEpochMs: grant.issuedAtEpochMs,
						accessorDisplayNameDeclaredAtIssue: grant.accessorDisplayNameDeclaredAtIssue,
					})),
					localSettings: {
						acceptsNewTasksFromPeerInstances: localOverview.settings.acceptsNewTasksFromPeerInstances,
						releasesTasksToPeerInstances: localOverview.settings.releasesTasksToPeerInstances,
					},
					note: "此处反映本机签发且未撤销的绑定 grant；若对端已移除本机配对，无 SSH 时本机无法感知。",
				},
				peerToLocal: {
					direction: `${peerDisplayName} -> ${localOverview.identity.displayName}`,
					status: peerToLocalStatus,
					peerGrantId: pairedPeer?.grantId ?? null,
					ingressBaseUrl: pairedPeer?.ingressBaseUrl ?? null,
					permissionLevel: peerToLocalPermissionLevel,
					peerSettings: peerToLocalHandshake
						? {
								acceptsNewTasksFromPeerInstances: peerToLocalHandshake.acceptsNewTasksFromPeerInstances,
								releasesTasksToPeerInstances: peerToLocalHandshake.releasesTasksToPeerInstances,
							}
						: null,
					failureMessage: checkOutcome && !checkOutcome.check.reachable ? checkOutcome.check.message : null,
				},
			};
		}),
	);

	return {
		directionality: {
			scope: "bidirectional_overview" as const,
			agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
		},
		localInstance: {
			persistentKanbanInstanceId: localOverview.identity.persistentKanbanInstanceId,
			displayName: localOverview.identity.displayName,
			settings: localOverview.settings,
		},
		pairs,
		...(options.instance ? {} : { unboundIssuedGrants }),
	};
}

export async function executeSetBidirectionalPermission(
	adapter: BidirectionalGrantLocalAdapter,
	remoteRunner: RemoteKanbanSshCommandRunner,
	input: {
		instance: string;
		permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
		peerSsh?: string;
		peerKanbanBin?: string;
		localGrantId?: string;
		acceptsNewTasks?: boolean;
		releasesTasks?: boolean;
		dryRun?: boolean;
	},
) {
	const [localOverview, grants, peers] = await Promise.all([
		adapter.getLocalInstanceOverview(),
		adapter.listGrants(),
		adapter.listPairedPeers(),
	]);
	const peer = matchPairedPeerByNameOrId(peers, input.instance);
	const safePeerGrantId = validateSafeGrantIdForRemoteCommand(peer.grantId);

	const activeBoundLocalGrants = grants.filter(
		(grant) =>
			grant.revokedAtEpochMs === null &&
			grant.boundAccessorPersistentKanbanInstanceId === peer.persistentKanbanInstanceId,
	);
	let localGrant: IssuedPeerKanbanInstanceAccessGrantSummary;
	if (input.localGrantId) {
		const found = grants.find((grant) => grant.grantId === input.localGrantId);
		if (!found) {
			throw new Error(`本机不存在 grant：${input.localGrantId}`);
		}
		if (found.revokedAtEpochMs !== null) {
			throw new Error(`本机 grant（${input.localGrantId}）已撤销，不能修改档位。`);
		}
		if (found.boundAccessorPersistentKanbanInstanceId !== peer.persistentKanbanInstanceId) {
			throw new Error(
				`--local-grant-id ${input.localGrantId} 未绑定到「${peer.displayName}」（${peer.persistentKanbanInstanceId}）。`,
			);
		}
		localGrant = found;
	} else if (activeBoundLocalGrants.length === 1 && activeBoundLocalGrants[0]) {
		localGrant = activeBoundLocalGrants[0];
	} else if (activeBoundLocalGrants.length === 0) {
		throw new Error(
			`本机尚未向「${peer.displayName}」（${peer.persistentKanbanInstanceId}）签发并绑定有效 grant，当前仅存在单向配对；请改用 \`kanban instance grant pair-bidirectional\` 补齐双向配对，或先在两端完成配对后再同步权限。`,
		);
	} else {
		const candidateIds = activeBoundLocalGrants.map((grant) => grant.grantId).join("、");
		throw new Error(
			`本机对「${peer.displayName}」存在 ${activeBoundLocalGrants.length} 条未撤销的绑定 grant（${candidateIds}），请显式传入 --local-grant-id <id> 或先撤销多余 grant。`,
		);
	}

	const safeLocalGrantId = validateSafeGrantIdForRemoteCommand(localGrant.grantId);
	const checkBefore = await adapter.checkPairedPeer(peer.persistentKanbanInstanceId);
	const peerHandshakeBefore = checkBefore.check.reachable ? checkBefore.check.handshake : null;
	if (!checkBefore.check.reachable && checkBefore.check.failureKind === "access_denied") {
		throw new Error(
			`「${peer.displayName}」已拒绝本机保存的 grant（access_denied，可能已被撤销）；无法直接调权，请改用 \`kanban instance grant pair-bidirectional --peer-ssh <user@host> --permission ${input.permissionLevel}\` 重新建立授权。`,
		);
	}

	const settingsFlags = buildSettingsFlagsForDisplay({
		acceptsNewTasks: input.acceptsNewTasks,
		releasesTasks: input.releasesTasks,
	});
	const settingsFlagsSegment = settingsFlags.length > 0 ? ` ${settingsFlags.join(" ")}` : "";
	const quotedPeerDisplayName = posixSingleQuote(peer.displayName);
	const localGrantCommand = `kanban instance grant set-permission --grant-id ${posixSingleQuote(safeLocalGrantId)} --permission ${input.permissionLevel}`;
	const peerGrantCommand = `kanban instance grant set-permission --grant-id ${posixSingleQuote(safePeerGrantId)} --permission ${input.permissionLevel}`;
	const localSettingsCommand = settingsFlags.length > 0 ? `kanban instance settings${settingsFlagsSegment}` : null;
	const peerSettingsCommand = settingsFlags.length > 0 ? `kanban instance settings${settingsFlagsSegment}` : null;
	const verifyCommand = `kanban instance grant status --instance ${quotedPeerDisplayName}`;
	const sshShortcutCommand = `kanban instance grant set-bidirectional-permission --instance ${quotedPeerDisplayName} --permission ${input.permissionLevel}${settingsFlagsSegment} --peer-ssh <user@host>`;

	const localNeedsGrantChange = localGrant.permissionLevel !== input.permissionLevel;
	const peerNeedsGrantChange =
		!checkBefore.check.reachable || peerHandshakeBefore?.grantedPermissionLevel !== input.permissionLevel;
	const beforeSummary = {
		localToPeer: {
			direction: `${localOverview.identity.displayName} -> ${peer.displayName}`,
			grantId: safeLocalGrantId,
			currentPermissionLevel: localGrant.permissionLevel,
			targetPermissionLevel: input.permissionLevel,
			needsGrantChange: localNeedsGrantChange,
			currentLocalSettings: {
				acceptsNewTasksFromPeerInstances: localOverview.settings.acceptsNewTasksFromPeerInstances,
				releasesTasksToPeerInstances: localOverview.settings.releasesTasksToPeerInstances,
			},
		},
		peerToLocal: {
			direction: `${peer.displayName} -> ${localOverview.identity.displayName}`,
			grantId: safePeerGrantId,
			reachableBefore: checkBefore.check.reachable,
			currentPermissionLevel: peerHandshakeBefore?.grantedPermissionLevel ?? null,
			targetPermissionLevel: input.permissionLevel,
			needsGrantChange: peerNeedsGrantChange,
			currentPeerSettings: peerHandshakeBefore
				? {
						acceptsNewTasksFromPeerInstances: peerHandshakeBefore.acceptsNewTasksFromPeerInstances,
						releasesTasksToPeerInstances: peerHandshakeBefore.releasesTasksToPeerInstances,
					}
				: null,
		},
	};
	const previewCommands = {
		oneStepViaSsh: sshShortcutCommand,
		manualLocalCommands: [
			...(localNeedsGrantChange ? [localGrantCommand] : []),
			...(localSettingsCommand ? [localSettingsCommand] : []),
		],
		manualPeerCommands: [
			...(peerNeedsGrantChange ? [peerGrantCommand] : []),
			...(peerSettingsCommand ? [peerSettingsCommand] : []),
		],
		verifyCommand,
	};

	if (input.dryRun) {
		return {
			ok: true,
			dryRun: true,
			bidirectionalStatus: "dry_run_preview" as const,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			...beforeSummary,
			commands: previewCommands,
		};
	}

	if (!input.peerSsh) {
		return {
			ok: false,
			bidirectionalStatus: "remote_admin_channel_required" as const,
			error: "对端入口按安全边界禁止远程修改 grant，未修改本机任何权限。请传入 --peer-ssh <ssh-target> 一步完成双向同步，或分别在两端执行下方命令后用 grant status 核验。",
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			...beforeSummary,
			commands: previewCommands,
		};
	}

	const validatedPeerSsh = validatePeerSshTarget(input.peerSsh);
	const validatedPeerKanbanBin =
		input.peerKanbanBin !== undefined ? validatePeerKanbanBin(input.peerKanbanBin) : undefined;

	// 写入任何一端前，先经 SSH 核验远端实例持久身份及远端仍持有本机配对记录，防止 --peer-ssh 填错机器或改到已弃用 grant。
	const remoteShowResult = await runRemoteSafely(remoteRunner, {
		peerSsh: validatedPeerSsh,
		peerKanbanBin: validatedPeerKanbanBin,
		args: ["instance", "show"],
	});
	const remoteOverview = readRemoteOverviewIdentityAndSettings(remoteShowResult, validatedPeerSsh);
	if (remoteOverview.persistentKanbanInstanceId !== peer.persistentKanbanInstanceId) {
		throw new Error(
			`SSH 目标「${validatedPeerSsh}」上的 Kanban 实例是「${remoteOverview.displayName}」（${remoteOverview.persistentKanbanInstanceId}），与目标对端「${peer.displayName}」（${peer.persistentKanbanInstanceId}）不符；已中止，未修改任何权限。`,
		);
	}
	const remotePeerListResult = await runRemoteSafely(remoteRunner, {
		peerSsh: validatedPeerSsh,
		peerKanbanBin: validatedPeerKanbanBin,
		args: ["instance", "peer", "list"],
	});
	const remotePeers = readRemotePeerList(remotePeerListResult);
	if (remotePeers === null) {
		throw new Error(describeRemoteCommandFailure(validatedPeerSsh, "instance peer list", remotePeerListResult));
	}
	const remoteRecordForLocal =
		remotePeers.find(
			(candidate) => candidate.persistentKanbanInstanceId === localOverview.identity.persistentKanbanInstanceId,
		) ?? null;
	if (!remoteRecordForLocal) {
		throw new Error(
			`远端实例「${remoteOverview.displayName}」当前没有保存本机（${localOverview.identity.displayName}）的配对记录（可能执行过 peer remove）；已中止，未修改任何权限。请改用 \`kanban instance grant pair-bidirectional --peer-ssh ${posixSingleQuote(validatedPeerSsh)} --permission ${input.permissionLevel}\` 重新建立双向配对。`,
		);
	}
	if (remoteRecordForLocal.grantId !== safeLocalGrantId) {
		throw new Error(
			`远端实例「${remoteOverview.displayName}」当前持有的本机 grantId 为 ${remoteRecordForLocal.grantId}，与本机待修改的 ${safeLocalGrantId} 不一致；已中止，未修改任何权限。请显式传入 --local-grant-id ${posixSingleQuote(remoteRecordForLocal.grantId)} 或清理多余授权。`,
		);
	}

	const previousLocalPermissionLevel = localGrant.permissionLevel;
	const previousLocalSettings = {
		acceptsNewTasksFromPeerInstances: localOverview.settings.acceptsNewTasksFromPeerInstances,
		releasesTasksToPeerInstances: localOverview.settings.releasesTasksToPeerInstances,
	};
	let localGrantChanged = false;
	let localSettingsChanged = false;
	let remoteGrantOutcome: "unchanged" | "applied" | "not_applied" | "unconfirmed_may_have_applied" = "unchanged";
	let remoteSettingsOutcome: "unchanged" | "applied" | "not_applied" | "unconfirmed_may_have_applied" = "unchanged";

	const buildPartialFailureRemediation = (failureMessage: string) => {
		const rollbackLocalCommands: string[] = [];
		if (localGrantChanged) {
			rollbackLocalCommands.push(
				`kanban instance grant set-permission --grant-id ${posixSingleQuote(safeLocalGrantId)} --permission ${previousLocalPermissionLevel}`,
			);
		}
		if (localSettingsChanged) {
			const rollbackFlags = buildSettingsFlagsForDisplay({
				...(localSettingsPatch.acceptsNewTasksFromPeerInstances !== undefined
					? { acceptsNewTasks: previousLocalSettings.acceptsNewTasksFromPeerInstances }
					: {}),
				...(localSettingsPatch.releasesTasksToPeerInstances !== undefined
					? { releasesTasks: previousLocalSettings.releasesTasksToPeerInstances }
					: {}),
			});
			if (rollbackFlags.length > 0) {
				rollbackLocalCommands.push(`kanban instance settings ${rollbackFlags.join(" ")}`);
			}
		}
		const rollbackRemoteCommands: string[] = [];
		if (
			(remoteGrantOutcome === "applied" || remoteGrantOutcome === "unconfirmed_may_have_applied") &&
			peerHandshakeBefore
		) {
			rollbackRemoteCommands.push(
				`kanban instance grant set-permission --grant-id ${posixSingleQuote(safePeerGrantId)} --permission ${peerHandshakeBefore.grantedPermissionLevel}`,
			);
		}
		const retryRemoteCommands: string[] = [];
		if (peerNeedsGrantChange && remoteGrantOutcome !== "applied") {
			retryRemoteCommands.push(peerGrantCommand);
		}
		if (peerSettingsCommand && remoteSettingsOutcome !== "applied") {
			retryRemoteCommands.push(peerSettingsCommand);
		}
		return {
			ok: false,
			bidirectionalStatus: "partial_local_applied_remote_failed" as const,
			error: failureMessage,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			localToPeer: {
				direction: `${localOverview.identity.displayName} -> ${peer.displayName}`,
				grantId: safeLocalGrantId,
				previousPermissionLevel: previousLocalPermissionLevel,
				currentPermissionLevel: localGrantChanged ? input.permissionLevel : previousLocalPermissionLevel,
				changed: localGrantChanged,
				settingsChanged: localSettingsChanged,
			},
			peerToLocal: {
				direction: `${peer.displayName} -> ${localOverview.identity.displayName}`,
				grantId: safePeerGrantId,
				previousPermissionLevel: peerHandshakeBefore?.grantedPermissionLevel ?? null,
				grantApplied: remoteGrantOutcome === "applied",
				grantOutcome: remoteGrantOutcome,
				settingsApplied: remoteSettingsOutcome === "applied",
				settingsOutcome: remoteSettingsOutcome,
			},
			remediation: {
				retryRemoteCommands,
				rollbackLocalCommands,
				...(rollbackRemoteCommands.length > 0 ? { rollbackRemoteCommands } : {}),
				verifyCommand,
			},
		};
	};

	const localSettingsPatch: {
		acceptsNewTasksFromPeerInstances?: boolean;
		releasesTasksToPeerInstances?: boolean;
	} = {};
	if (
		input.acceptsNewTasks !== undefined &&
		input.acceptsNewTasks !== localOverview.settings.acceptsNewTasksFromPeerInstances
	) {
		localSettingsPatch.acceptsNewTasksFromPeerInstances = input.acceptsNewTasks;
	}
	if (
		input.releasesTasks !== undefined &&
		input.releasesTasks !== localOverview.settings.releasesTasksToPeerInstances
	) {
		localSettingsPatch.releasesTasksToPeerInstances = input.releasesTasks;
	}

	if (localNeedsGrantChange) {
		await adapter.setGrantPermissionLevel({
			grantId: safeLocalGrantId,
			permissionLevel: input.permissionLevel,
		});
		localGrantChanged = true;
	}
	if (Object.keys(localSettingsPatch).length > 0) {
		try {
			await adapter.updateLocalInstanceSettings(localSettingsPatch);
			localSettingsChanged = true;
		} catch (error) {
			if (!localGrantChanged) throw error;
			return buildPartialFailureRemediation(
				`本机 grant 已调整为 ${input.permissionLevel}，但更新本机实例开关失败：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	if (peerNeedsGrantChange) {
		const remoteGrantResult = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: [
				"instance",
				"grant",
				"set-permission",
				"--grant-id",
				safePeerGrantId,
				"--permission",
				input.permissionLevel,
			],
		});
		if (!remoteGrantResult.ok) {
			remoteGrantOutcome = remoteGrantResult.parsedJson ? "not_applied" : "unconfirmed_may_have_applied";
			return buildPartialFailureRemediation(
				describeRemoteCommandFailure(validatedPeerSsh, "instance grant set-permission", remoteGrantResult),
			);
		}
		remoteGrantOutcome = "applied";
	}

	const remoteSettingsArgs: string[] = [];
	if (
		input.acceptsNewTasks !== undefined &&
		input.acceptsNewTasks !== remoteOverview.settings.acceptsNewTasksFromPeerInstances
	) {
		remoteSettingsArgs.push("--accepts-new-tasks", String(input.acceptsNewTasks));
	}
	if (
		input.releasesTasks !== undefined &&
		input.releasesTasks !== remoteOverview.settings.releasesTasksToPeerInstances
	) {
		remoteSettingsArgs.push("--releases-tasks", String(input.releasesTasks));
	}
	if (remoteSettingsArgs.length > 0) {
		const remoteSettingsResult = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "settings", ...remoteSettingsArgs],
		});
		if (!remoteSettingsResult.ok) {
			remoteSettingsOutcome = remoteSettingsResult.parsedJson ? "not_applied" : "unconfirmed_may_have_applied";
			return buildPartialFailureRemediation(
				describeRemoteCommandFailure(validatedPeerSsh, "instance settings", remoteSettingsResult),
			);
		}
		remoteSettingsOutcome = "applied";
	}

	const [localOverviewAfter, checkAfter, remoteReverseCheckResult] = await Promise.all([
		adapter.getLocalInstanceOverview(),
		adapter.checkPairedPeer(peer.persistentKanbanInstanceId),
		runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "peer", "check", "--instance", localOverview.identity.persistentKanbanInstanceId],
		}),
	]);
	if (!checkAfter.check.reachable) {
		const verificationFailureStatus =
			checkAfter.check.failureKind === "access_denied"
				? ("verification_access_denied" as const)
				: checkAfter.check.failureKind === "peer_reported_error"
					? ("verification_peer_error" as const)
					: ("verification_peer_unreachable" as const);
		return {
			ok: false,
			bidirectionalStatus: verificationFailureStatus,
			error: `两端命令已执行，但对端握手复核失败（${checkAfter.check.failureKind}）：${checkAfter.check.message}。请检查对端入口状态后执行 \`${verifyCommand}\` 复核。`,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			localToPeer: {
				direction: `${localOverviewAfter.identity.displayName} -> ${peer.displayName}`,
				grantId: safeLocalGrantId,
				previousPermissionLevel: previousLocalPermissionLevel,
				currentPermissionLevel: input.permissionLevel,
				changed: localGrantChanged,
			},
			peerToLocal: {
				direction: `${peer.displayName} -> ${localOverviewAfter.identity.displayName}`,
				grantId: safePeerGrantId,
				grantApplied: remoteGrantOutcome === "applied",
				settingsApplied: remoteSettingsOutcome === "applied",
				verifiedByHandshake: false,
			},
			verifyCommand,
		};
	}

	const remoteReverseCheckOutcome = readRemotePeerCheckOutcome(remoteReverseCheckResult);
	if (!remoteReverseCheckOutcome || !remoteReverseCheckOutcome.reachable) {
		return {
			ok: false,
			bidirectionalStatus: "verification_reverse_handshake_failed" as const,
			error: remoteReverseCheckOutcome
				? `两端命令已执行，但远端向本机握手复核失败（${remoteReverseCheckOutcome.failureKind ?? "unreachable"}）：${remoteReverseCheckOutcome.failureMessage ?? "未知原因"}。`
				: describeRemoteCommandFailure(validatedPeerSsh, "instance peer check", remoteReverseCheckResult),
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			verifyCommand,
		};
	}

	const peerHandshakeAfter = checkAfter.check.handshake;
	const verificationMismatches = [
		...collectHandshakeVerificationMismatches({
			directionLabel: `${localOverviewAfter.identity.displayName} -> ${peer.displayName}`,
			handshake: remoteReverseCheckOutcome,
			expectedPermissionLevel: input.permissionLevel,
			expectedAcceptsNewTasks: input.acceptsNewTasks,
			expectedReleasesTasks: input.releasesTasks,
		}),
		...collectHandshakeVerificationMismatches({
			directionLabel: `${peer.displayName} -> ${localOverviewAfter.identity.displayName}`,
			handshake: peerHandshakeAfter,
			expectedPermissionLevel: input.permissionLevel,
			expectedAcceptsNewTasks: input.acceptsNewTasks,
			expectedReleasesTasks: input.releasesTasks,
		}),
	];
	if (verificationMismatches.length > 0) {
		return {
			ok: false,
			bidirectionalStatus: "verification_mismatch" as const,
			error: `已执行两端命令，但握手复核未全部符合目标：${verificationMismatches.join("；")}。`,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			verifyCommand,
		};
	}

	return {
		ok: true,
		bidirectionalStatus: "completed" as const,
		directionality: {
			scope: "bidirectional" as const,
			agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
		},
		localToPeer: {
			direction: `${localOverviewAfter.identity.displayName} -> ${peer.displayName}`,
			grantId: safeLocalGrantId,
			previousPermissionLevel: previousLocalPermissionLevel,
			currentPermissionLevel: input.permissionLevel,
			changed: localGrantChanged,
			verifiedByReverseHandshake: true,
			localSettings: {
				acceptsNewTasksFromPeerInstances: localOverviewAfter.settings.acceptsNewTasksFromPeerInstances,
				releasesTasksToPeerInstances: localOverviewAfter.settings.releasesTasksToPeerInstances,
				changed: localSettingsChanged,
			},
		},
		peerToLocal: {
			direction: `${peer.displayName} -> ${localOverviewAfter.identity.displayName}`,
			grantId: safePeerGrantId,
			previousPermissionLevel: peerHandshakeBefore?.grantedPermissionLevel ?? null,
			currentPermissionLevel: peerHandshakeAfter.grantedPermissionLevel,
			changed: remoteGrantOutcome === "applied",
			verifiedByHandshake: true,
			peerSettings: {
				acceptsNewTasksFromPeerInstances: peerHandshakeAfter.acceptsNewTasksFromPeerInstances,
				releasesTasksToPeerInstances: peerHandshakeAfter.releasesTasksToPeerInstances,
				changed: remoteSettingsOutcome === "applied",
			},
		},
	};
}

export async function executePairBidirectional(
	adapter: BidirectionalGrantLocalAdapter,
	remoteRunner: RemoteKanbanSshCommandRunner,
	input: {
		peerSsh: string;
		permissionLevel: PeerKanbanInstanceAccessPermissionLevel;
		localIngressUrl?: string;
		peerIngressUrl?: string;
		peerKanbanBin?: string;
		acceptsNewTasks?: boolean;
		releasesTasks?: boolean;
		dryRun?: boolean;
	},
) {
	const validatedPeerSsh = validatePeerSshTarget(input.peerSsh);
	const validatedPeerKanbanBin =
		input.peerKanbanBin !== undefined ? validatePeerKanbanBin(input.peerKanbanBin) : undefined;

	const [localOverview, grants, peers, remoteShowResult] = await Promise.all([
		adapter.getLocalInstanceOverview(),
		adapter.listGrants(),
		adapter.listPairedPeers(),
		runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "show"],
		}),
	]);
	const remoteOverview = readRemoteOverviewIdentityAndSettings(remoteShowResult, validatedPeerSsh);
	if (remoteOverview.persistentKanbanInstanceId === localOverview.identity.persistentKanbanInstanceId) {
		throw new Error("远端 SSH 目标与本机是同一个 Kanban 实例，不能与自己双向配对。");
	}

	const existingLocalGrantsToRemote = grants.filter(
		(grant) =>
			grant.revokedAtEpochMs === null &&
			grant.boundAccessorPersistentKanbanInstanceId === remoteOverview.persistentKanbanInstanceId,
	);
	const existingPairedPeerRecord =
		peers.find((peer) => peer.persistentKanbanInstanceId === remoteOverview.persistentKanbanInstanceId) ?? null;

	// 同时核查远端配对记录与本机保存的对端记录是否依然有效（防止远端曾 peer remove 或撤权后被误判为已双向配对）。
	const remotePeerListResult = await runRemoteSafely(remoteRunner, {
		peerSsh: validatedPeerSsh,
		peerKanbanBin: validatedPeerKanbanBin,
		args: ["instance", "peer", "list"],
	});
	const remotePeers = readRemotePeerList(remotePeerListResult);
	const remoteRecordForLocal =
		remotePeers?.find(
			(peer) => peer.persistentKanbanInstanceId === localOverview.identity.persistentKanbanInstanceId,
		) ?? null;
	const matchingLocalGrantForRemote =
		remoteRecordForLocal !== null
			? (existingLocalGrantsToRemote.find((grant) => grant.grantId === remoteRecordForLocal.grantId) ?? null)
			: null;
	// 若远端能返回 peer list，以远端实际持有的 grantId 为准；若远端无记录则说明远端曾 peer remove，需重新配对 localToPeer。
	const localToPeerReusableGrant =
		remotePeers !== null
			? matchingLocalGrantForRemote
			: existingLocalGrantsToRemote.length === 1
				? (existingLocalGrantsToRemote[0] ?? null)
				: null;

	if (remotePeers === null && existingLocalGrantsToRemote.length > 1) {
		const ids = existingLocalGrantsToRemote.map((grant) => grant.grantId).join("、");
		throw new Error(
			`本机已对「${remoteOverview.displayName}」存在 ${existingLocalGrantsToRemote.length} 条未撤销的绑定 grant（${ids}），且无法读取远端 peer list，请先撤销多余授权后再操作。`,
		);
	}

	const localCheckBefore = existingPairedPeerRecord
		? await adapter.checkPairedPeer(remoteOverview.persistentKanbanInstanceId)
		: null;
	const peerToLocalRevoked =
		localCheckBefore !== null &&
		!localCheckBefore.check.reachable &&
		localCheckBefore.check.failureKind === "access_denied";
	const peerToLocalReusable = existingPairedPeerRecord !== null && !peerToLocalRevoked;

	if (localToPeerReusableGrant !== null && peerToLocalReusable) {
		return {
			ok: false,
			bidirectionalStatus: "already_bidirectionally_paired" as const,
			error: `本机与「${remoteOverview.displayName}」已完成双向配对，请改用 \`kanban instance grant set-bidirectional-permission --instance ${posixSingleQuote(remoteOverview.displayName)} --permission ${input.permissionLevel} --peer-ssh ${posixSingleQuote(validatedPeerSsh)}\` 调整权限，以免重复签发 grant。`,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
		};
	}

	const effectiveLocalIngressUrl = localToPeerReusableGrant
		? null
		: resolveReachableIngressBaseUrl({
				explicitUrl: input.localIngressUrl,
				listener: localOverview.settings.ingressListener,
				activeListener: localOverview.activeIngressListenerInThisRuntimeProcess,
				instanceLabel: `本实例（${localOverview.identity.displayName}）`,
				flagName: "--local-ingress-url",
			});
	const effectivePeerIngressUrl = peerToLocalReusable
		? existingPairedPeerRecord.ingressBaseUrl
		: resolveReachableIngressBaseUrl({
				explicitUrl: input.peerIngressUrl,
				listener: remoteOverview.settings.ingressListener,
				activeListener: remoteOverview.activeIngressListener,
				instanceLabel: `远端实例（${remoteOverview.displayName}）`,
				flagName: "--peer-ingress-url",
			});

	const plan = {
		localInstance: {
			persistentKanbanInstanceId: localOverview.identity.persistentKanbanInstanceId,
			displayName: localOverview.identity.displayName,
		},
		peerInstance: {
			persistentKanbanInstanceId: remoteOverview.persistentKanbanInstanceId,
			displayName: remoteOverview.displayName,
		},
		localToPeerAction: localToPeerReusableGrant
			? localToPeerReusableGrant.permissionLevel === input.permissionLevel
				? ("reuse_existing_grant" as const)
				: ("update_existing_grant_permission" as const)
			: ("issue_read_then_pair_via_stdin_then_upgrade" as const),
		peerToLocalAction: peerToLocalReusable
			? ("update_existing_peer_grant_permission" as const)
			: ("issue_read_on_peer_then_pair_locally_then_upgrade" as const),
		targetPermissionLevel: input.permissionLevel,
		requestedSettings: {
			...(input.acceptsNewTasks !== undefined ? { acceptsNewTasksFromPeerInstances: input.acceptsNewTasks } : {}),
			...(input.releasesTasks !== undefined ? { releasesTasksToPeerInstances: input.releasesTasks } : {}),
		},
		localIngressUrlForPeer: effectiveLocalIngressUrl,
		peerIngressUrlForLocal: effectivePeerIngressUrl,
	};

	if (input.dryRun) {
		return {
			ok: true,
			dryRun: true,
			bidirectionalStatus: "dry_run_preview" as const,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			plan,
		};
	}

	const tryAutoRevokeLocalGrant = async (grantId: string): Promise<boolean> => {
		try {
			await adapter.revokeGrant({ grantId });
			return true;
		} catch {
			return false;
		}
	};
	const tryAutoRevokeRemoteGrant = async (grantId: string): Promise<boolean> => {
		const safeId = validateSafeGrantIdForRemoteCommand(grantId);
		const revokeRes = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "grant", "revoke", "--grant-id", safeId],
		});
		return revokeRes.ok;
	};

	// 1. 建立或对齐 localToPeer（本机 → 远端）。新签发一律先按最低档 read 签发并完成握手核验身份，
	// 防止入口地址误填时向非预期服务暴露高档位（operate / act_as_user）令牌；失败时立即自动撤销。
	let localToPeerGrantId: string;
	let newlyIssuedLocalGrantId: string | null = null;
	if (localToPeerReusableGrant) {
		localToPeerGrantId = validateSafeGrantIdForRemoteCommand(localToPeerReusableGrant.grantId);
		if (localToPeerReusableGrant.permissionLevel !== input.permissionLevel) {
			await adapter.setGrantPermissionLevel({
				grantId: localToPeerGrantId,
				permissionLevel: input.permissionLevel,
			});
		}
	} else {
		const issuedLocal = await adapter.issueGrant({
			accessorDisplayName: remoteOverview.displayName,
			permissionLevel: "read",
		});
		localToPeerGrantId = validateSafeGrantIdForRemoteCommand(issuedLocal.grant.grantId);
		newlyIssuedLocalGrantId = localToPeerGrantId;
		const remotePeerAddResult = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "peer", "add", "--url", effectiveLocalIngressUrl as string, "--pairing-code-stdin"],
			stdinText: `${issuedLocal.pairingCode}\n`,
		});
		if (!remotePeerAddResult.ok) {
			const autoRevokedLocalGrant = await tryAutoRevokeLocalGrant(newlyIssuedLocalGrantId);
			return {
				ok: false,
				bidirectionalStatus: "partial_failure_local_grant_issued_remote_pair_failed" as const,
				error: describeRemoteCommandFailure(validatedPeerSsh, "instance peer add", remotePeerAddResult),
				directionality: {
					scope: "bidirectional" as const,
					agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
				},
				cleanup: {
					newlyIssuedLocalGrantId,
					autoRevokedLocalGrant,
					...(autoRevokedLocalGrant
						? {}
						: {
								revokeLocalGrantCommand: `kanban instance grant revoke --grant-id ${posixSingleQuote(newlyIssuedLocalGrantId)}`,
							}),
				},
			};
		}
		if (input.permissionLevel !== "read") {
			await adapter.setGrantPermissionLevel({
				grantId: localToPeerGrantId,
				permissionLevel: input.permissionLevel,
			});
		}
	}

	// 2. 建立或对齐 peerToLocal（远端 → 本机）：同样先签 read、本机握手确认身份后再升档，失败即自动撤销。
	let peerToLocalGrantId: string;
	let newlyIssuedRemoteGrantId: string | null = null;
	if (peerToLocalReusable) {
		peerToLocalGrantId = validateSafeGrantIdForRemoteCommand(existingPairedPeerRecord.grantId);
		const remoteSetResult = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: [
				"instance",
				"grant",
				"set-permission",
				"--grant-id",
				peerToLocalGrantId,
				"--permission",
				input.permissionLevel,
			],
		});
		if (!remoteSetResult.ok) {
			return {
				ok: false,
				bidirectionalStatus: "partial_failure_peer_grant_update_failed" as const,
				error: describeRemoteCommandFailure(validatedPeerSsh, "instance grant set-permission", remoteSetResult),
				directionality: {
					scope: "bidirectional" as const,
					agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
				},
				localToPeerGrantId,
				...(newlyIssuedLocalGrantId
					? {
							cleanup: {
								newlyIssuedLocalGrantId,
								revokeLocalGrantCommand: `kanban instance grant revoke --grant-id ${posixSingleQuote(newlyIssuedLocalGrantId)}`,
							},
						}
					: {}),
			};
		}
	} else {
		const remoteIssueResult = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: [
				"instance",
				"grant",
				"issue",
				"--accessor-name",
				localOverview.identity.displayName,
				"--permission",
				"read",
			],
		});
		if (!remoteIssueResult.ok || !remoteIssueResult.parsedJson) {
			return {
				ok: false,
				bidirectionalStatus: "partial_failure_remote_grant_issue_failed" as const,
				error: describeRemoteCommandFailure(validatedPeerSsh, "instance grant issue", remoteIssueResult),
				directionality: {
					scope: "bidirectional" as const,
					agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
				},
				localToPeerGrantId,
				...(newlyIssuedLocalGrantId
					? {
							cleanup: {
								newlyIssuedLocalGrantId,
								revokeLocalGrantCommand: `kanban instance grant revoke --grant-id ${posixSingleQuote(newlyIssuedLocalGrantId)}`,
							},
						}
					: {}),
			};
		}
		const remotePairingCode = remoteIssueResult.parsedJson.pairingCode;
		const remoteGrantObj = remoteIssueResult.parsedJson.grant as { grantId?: unknown } | undefined;
		if (typeof remotePairingCode !== "string" || typeof remoteGrantObj?.grantId !== "string") {
			return {
				ok: false,
				bidirectionalStatus: "partial_failure_remote_grant_issue_failed" as const,
				error: `远端（${validatedPeerSsh}）的 \`kanban instance grant issue\` 响应缺少 pairingCode 或 grantId。`,
				directionality: {
					scope: "bidirectional" as const,
					agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
				},
				localToPeerGrantId,
				...(newlyIssuedLocalGrantId
					? {
							cleanup: {
								newlyIssuedLocalGrantId,
								revokeLocalGrantCommand: `kanban instance grant revoke --grant-id ${posixSingleQuote(newlyIssuedLocalGrantId)}`,
							},
						}
					: {}),
			};
		}
		peerToLocalGrantId = validateSafeGrantIdForRemoteCommand(remoteGrantObj.grantId);
		newlyIssuedRemoteGrantId = peerToLocalGrantId;
		try {
			await adapter.pairWithOwningInstance({
				ingressBaseUrl: effectivePeerIngressUrl,
				pairingCode: remotePairingCode,
			});
		} catch (error) {
			const autoRevokedRemoteGrant = await tryAutoRevokeRemoteGrant(newlyIssuedRemoteGrantId);
			return {
				ok: false,
				bidirectionalStatus: "partial_failure_remote_grant_issued_local_pair_failed" as const,
				error: `远端已签发临时只读 grant（${peerToLocalGrantId}），但本机配对连接失败：${error instanceof Error ? error.message : String(error)}`,
				directionality: {
					scope: "bidirectional" as const,
					agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
				},
				localToPeerGrantId,
				cleanup: {
					remoteIssuedGrantId: peerToLocalGrantId,
					autoRevokedRemoteGrant,
					...(autoRevokedRemoteGrant
						? {}
						: {
								revokeRemoteGrantCommand: `kanban instance grant revoke --grant-id ${posixSingleQuote(peerToLocalGrantId)}`,
							}),
					...(newlyIssuedLocalGrantId
						? {
								newlyIssuedLocalGrantId,
								revokeLocalGrantCommand: `kanban instance grant revoke --grant-id ${posixSingleQuote(newlyIssuedLocalGrantId)}`,
							}
						: {}),
				},
			};
		}
		if (input.permissionLevel !== "read") {
			const remoteUpgradeResult = await runRemoteSafely(remoteRunner, {
				peerSsh: validatedPeerSsh,
				peerKanbanBin: validatedPeerKanbanBin,
				args: [
					"instance",
					"grant",
					"set-permission",
					"--grant-id",
					peerToLocalGrantId,
					"--permission",
					input.permissionLevel,
				],
			});
			if (!remoteUpgradeResult.ok) {
				return {
					ok: false,
					bidirectionalStatus: "partial_failure_peer_grant_update_failed" as const,
					error: describeRemoteCommandFailure(
						validatedPeerSsh,
						"instance grant set-permission",
						remoteUpgradeResult,
					),
					directionality: {
						scope: "bidirectional" as const,
						agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
					},
					localToPeerGrantId,
					peerToLocalGrantId,
				};
			}
		}
	}

	// 3. 仅在双方配对与档位完成后，再按显式要求同步两端实例级开关，避免配对失败却提前改动全局设置。
	const previousLocalSettings = {
		acceptsNewTasksFromPeerInstances: localOverview.settings.acceptsNewTasksFromPeerInstances,
		releasesTasksToPeerInstances: localOverview.settings.releasesTasksToPeerInstances,
	};
	const localSettingsPatch: {
		acceptsNewTasksFromPeerInstances?: boolean;
		releasesTasksToPeerInstances?: boolean;
	} = {};
	if (
		input.acceptsNewTasks !== undefined &&
		input.acceptsNewTasks !== localOverview.settings.acceptsNewTasksFromPeerInstances
	) {
		localSettingsPatch.acceptsNewTasksFromPeerInstances = input.acceptsNewTasks;
	}
	if (
		input.releasesTasks !== undefined &&
		input.releasesTasks !== localOverview.settings.releasesTasksToPeerInstances
	) {
		localSettingsPatch.releasesTasksToPeerInstances = input.releasesTasks;
	}
	let localSettingsChanged = false;
	if (Object.keys(localSettingsPatch).length > 0) {
		await adapter.updateLocalInstanceSettings(localSettingsPatch);
		localSettingsChanged = true;
	}
	const remoteSettingsFlags = buildSettingsFlagsForDisplay({
		acceptsNewTasks: input.acceptsNewTasks,
		releasesTasks: input.releasesTasks,
	});
	if (remoteSettingsFlags.length > 0) {
		const remoteSettingsResult = await runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "settings", ...remoteSettingsFlags],
		});
		if (!remoteSettingsResult.ok) {
			const rollbackLocalSettingsFlags = localSettingsChanged
				? buildSettingsFlagsForDisplay({
						...(localSettingsPatch.acceptsNewTasksFromPeerInstances !== undefined
							? { acceptsNewTasks: previousLocalSettings.acceptsNewTasksFromPeerInstances }
							: {}),
						...(localSettingsPatch.releasesTasksToPeerInstances !== undefined
							? { releasesTasks: previousLocalSettings.releasesTasksToPeerInstances }
							: {}),
					})
				: [];
			return {
				ok: false,
				bidirectionalStatus: "partial_failure_settings_update_failed" as const,
				error: describeRemoteCommandFailure(validatedPeerSsh, "instance settings", remoteSettingsResult),
				directionality: {
					scope: "bidirectional" as const,
					agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
				},
				localToPeerGrantId,
				peerToLocalGrantId,
				remediation: {
					retryRemoteCommands: [`kanban instance settings ${remoteSettingsFlags.join(" ")}`],
					rollbackLocalCommands:
						rollbackLocalSettingsFlags.length > 0
							? [`kanban instance settings ${rollbackLocalSettingsFlags.join(" ")}`]
							: [],
				},
			};
		}
	}

	// 4. 双向握手复核：本机查远端（peerToLocal）且远端查本机（localToPeer）。
	const [verifiedPeerCheck, remotePeerCheckResult] = await Promise.all([
		adapter.checkPairedPeer(remoteOverview.persistentKanbanInstanceId),
		runRemoteSafely(remoteRunner, {
			peerSsh: validatedPeerSsh,
			peerKanbanBin: validatedPeerKanbanBin,
			args: ["instance", "peer", "check", "--instance", localOverview.identity.persistentKanbanInstanceId],
		}),
	]);
	if (!verifiedPeerCheck.check.reachable) {
		return {
			ok: false,
			bidirectionalStatus:
				verifiedPeerCheck.check.failureKind === "access_denied"
					? ("verification_access_denied" as const)
					: verifiedPeerCheck.check.failureKind === "peer_reported_error"
						? ("verification_peer_error" as const)
						: ("verification_peer_unreachable" as const),
			error: `双向配对命令已执行，但本机向「${remoteOverview.displayName}」握手复核失败（${verifiedPeerCheck.check.failureKind}）：${verifiedPeerCheck.check.message}`,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			localToPeerGrantId,
			peerToLocalGrantId,
		};
	}
	const peerToLocalMismatches = collectHandshakeVerificationMismatches({
		directionLabel: `${remoteOverview.displayName} -> ${localOverview.identity.displayName}`,
		handshake: verifiedPeerCheck.check.handshake,
		expectedPermissionLevel: input.permissionLevel,
		expectedAcceptsNewTasks: input.acceptsNewTasks,
		expectedReleasesTasks: input.releasesTasks,
	});
	const remoteCheckOutcome = readRemotePeerCheckOutcome(remotePeerCheckResult);
	if (!remoteCheckOutcome || !remoteCheckOutcome.reachable) {
		return {
			ok: false,
			bidirectionalStatus: "verification_reverse_handshake_failed" as const,
			error: remoteCheckOutcome
				? `双向配对命令已执行，但远端向本机握手复核失败（${remoteCheckOutcome.failureKind ?? "unreachable"}）：${remoteCheckOutcome.failureMessage ?? "未知原因"}`
				: describeRemoteCommandFailure(validatedPeerSsh, "instance peer check", remotePeerCheckResult),
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			localToPeerGrantId,
			peerToLocalGrantId,
		};
	}
	const localToPeerMismatches = collectHandshakeVerificationMismatches({
		directionLabel: `${localOverview.identity.displayName} -> ${remoteOverview.displayName}`,
		handshake: remoteCheckOutcome,
		expectedPermissionLevel: input.permissionLevel,
		expectedAcceptsNewTasks: input.acceptsNewTasks,
		expectedReleasesTasks: input.releasesTasks,
	});
	const allMismatches = [...localToPeerMismatches, ...peerToLocalMismatches];
	if (allMismatches.length > 0) {
		return {
			ok: false,
			bidirectionalStatus: "verification_mismatch" as const,
			error: `双向配对完成，但握手复核未全部符合目标：${allMismatches.join("；")}。`,
			directionality: {
				scope: "bidirectional" as const,
				agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
			},
			localToPeerGrantId,
			peerToLocalGrantId,
		};
	}

	return {
		ok: true,
		bidirectionalStatus: "completed" as const,
		directionality: {
			scope: "bidirectional" as const,
			agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
		},
		localToPeer: {
			direction: `${localOverview.identity.displayName} -> ${remoteOverview.displayName}`,
			grantId: localToPeerGrantId,
			permissionLevel: input.permissionLevel,
			verifiedByReverseHandshake: true,
		},
		peerToLocal: {
			direction: `${remoteOverview.displayName} -> ${localOverview.identity.displayName}`,
			grantId: peerToLocalGrantId,
			permissionLevel: verifiedPeerCheck.check.handshake.grantedPermissionLevel,
			verifiedByHandshake: true,
		},
	};
}
