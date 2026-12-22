import type { RuntimeAppRouterInputs, RuntimeAppRouterOutputs } from "@runtime-trpc";

// 跨实例连接状态、配对与 Grant 权限管理的纯前端展示与本地预览解析工具。
// 严禁引入 Node `Buffer` 或直接值引用 `src/core/peer-kanban-instance-access-contract.ts`（含 Buffer），
// 仅经 `@runtime-trpc` 纯类型引用对齐后端契约。

type PeerInstanceAccessOutputs = RuntimeAppRouterOutputs["peerInstanceAccess"];
type PeerInstanceAccessInputs = RuntimeAppRouterInputs["peerInstanceAccess"];

export type LocalInstancePeerAccessOverview = PeerInstanceAccessOutputs["getLocalInstanceOverview"];
export type IssuedPeerAccessGrantSummary = PeerInstanceAccessOutputs["listGrants"]["grants"][number];
export type PeerIngressAccessLogEntry = PeerInstanceAccessOutputs["listIngressAccessLog"]["entries"][number];
export type PairedPeerLiveStatus = PeerInstanceAccessOutputs["listPairedPeersWithLiveStatus"]["peers"][number];
export function peerReachabilityTone(status: PairedPeerLiveStatus["reachabilityStatus"]) {
	return status === "reachable"
		? { label: "在线", className: "bg-status-green/15 text-status-green border-status-green/35" }
		: status === "access_denied"
			? { label: "授权被拒", className: "bg-status-red/15 text-status-red border-status-red/35" }
			: status === "peer_reported_error"
				? {
						label: "安全 / 协议阻断",
						className: "bg-status-red/15 text-status-red border-status-red/35",
					}
				: status === "unreachable"
					? {
							label: "不可达",
							className: "bg-status-orange/15 text-status-orange border-status-orange/35",
						}
					: { label: "待探测", className: "bg-surface-3 text-text-secondary border-border" };
}
export type PairedPeerSummary = PairedPeerLiveStatus["peer"];
export type PairedPeerCheckResult = PeerInstanceAccessOutputs["checkPairedPeer"]["check"];
export type PairedPeerRecheckResponse = PeerInstanceAccessOutputs["recheckPairedPeer"];
export type PairedPeerEndpointProbeResult = PeerInstanceAccessOutputs["probePairedPeerEndpoints"]["probes"][number];
export type IssuePeerAccessGrantResponse = PeerInstanceAccessOutputs["issueGrant"];
export type RevokePeerAccessGrantResponse = PeerInstanceAccessOutputs["revokeGrant"];
export type PairWithOwningPeerInstanceResponse = PeerInstanceAccessOutputs["pairWithOwningInstance"];
export type RotateSelfSignedIngressTlsResponse = PeerInstanceAccessOutputs["rotateSelfSignedIngressTlsCertificate"];

export type PeerInstancePermissionLevel = IssuedPeerAccessGrantSummary["permissionLevel"];
export type PeerInstanceEndpointSelectionMode = NonNullable<PairedPeerSummary["endpointSelectionMode"]>;
export type PeerIngressEndpointEntry = NonNullable<PairedPeerSummary["ingressEndpoints"]>[number];
export type PeerInstanceEndpointKind = PeerIngressEndpointEntry["kind"];
export type PeerInstanceStateTransport = PairedPeerLiveStatus["activeStateTransport"];
export type PeerInstanceTransportSecurityMode = PairedPeerLiveStatus["transportSecurityMode"];
export type PeerInstanceReachabilityFailureReasonCode = NonNullable<
	PairedPeerLiveStatus["reachabilityFailureReasonCode"]
>;
export type PeerIngressListenerSettings = NonNullable<LocalInstancePeerAccessOverview["settings"]["ingressListener"]>;
export type PeerIngressTlsSettings = NonNullable<PeerIngressListenerSettings["tls"]>;
export type LocalInstanceSettingsUpdatePayload = Omit<
	PeerInstanceAccessInputs["updateLocalInstanceSettings"],
	"requireVerifiedWebUiPageLoadNonce"
>;
export type UpdatePairedPeerEndpointsPayload = Omit<
	PeerInstanceAccessInputs["updatePairedPeerEndpoints"],
	"requireVerifiedWebUiPageLoadNonce"
>;
export type PairWithOwningPeerInstancePayload = Omit<
	PeerInstanceAccessInputs["pairWithOwningInstance"],
	"requireVerifiedWebUiPageLoadNonce"
>;

export const PEER_INSTANCE_PERMISSION_LEVEL_ORDER: readonly PeerInstancePermissionLevel[] = [
	"read",
	"operate",
	"act_as_user",
];

export interface PeerPermissionLevelMetadata {
	level: PeerInstancePermissionLevel;
	label: string;
	shortLabel: string;
	summary: string;
	capabilities: readonly string[];
	restrictions: readonly string[];
	riskLevel: "low" | "medium" | "high";
	riskBadgeText: string;
	scenarioTag: string;
	upgradeWarning?: string;
}

export const PEER_PERMISSION_LEVEL_METADATA: Readonly<
	Record<PeerInstancePermissionLevel, PeerPermissionLevelMetadata>
> = {
	read: {
		level: "read",
		label: "只读（read）",
		shortLabel: "只读",
		summary: "仅查看项目目录、任务看板、Git Diff 与会话历史，不能执行任何写入操作。",
		capabilities: ["查看项目列表与看板状态", "以只读文档模式阅读会话记录与 diff"],
		restrictions: ["不可发消息、建卡或修改任务", "不可接入交互式终端或审批工具权限"],
		riskLevel: "low",
		riskBadgeText: "低风险",
		scenarioTag: "推荐：移动端看盘 / 只读观察",
	},
	operate: {
		level: "operate",
		label: "操作（operate）",
		shortLabel: "操作",
		summary: "可经看板渠道发消息、建卡、改任务与发起认领迁移；所属设备会在消息前明确标出来源设备。",
		capabilities: ["包含只读全部能力", "发消息、建卡、编辑任务、状态流转与任务迁移（附来源标记）"],
		restrictions: ["不可直连交互式终端", "不可直接答复 Agent 提问或批准工具权限"],
		riskLevel: "medium",
		riskBadgeText: "中风险",
		scenarioTag: "推荐：多机协作下发指令（带来源标记）",
		upgradeWarning: "升级为「操作（operate）」后，对方设备可在你的项目上发送消息、修改卡片与发起任务流转。",
	},
	act_as_user: {
		level: "act_as_user",
		label: "视同本人（act_as_user）",
		shortLabel: "视同本人",
		summary: "另加直连任务终端、答复 Agent 提问与批准工具权限；Agent 视同你在本机操作（本机来访日志仍完整记录）。",
		capabilities: [
			"包含只读与操作全部能力",
			"直连任务 PTY 终端（不含用户个人 Shell）",
			"答复 Agent 提问与批准工具执行权限",
		],
		restrictions: ["不可访问用户个人 Shell 或侧边栏会话", "不可修改本机设置、签发或撤销 Grant"],
		riskLevel: "high",
		riskBadgeText: "高权限 · 视同本人",
		scenarioTag: "推荐：本人主力设备间完全互操作",
		upgradeWarning:
			"高风险权限：对方将能直接向任务终端键入、答复 Agent 提问并批准工具执行，Agent 不会看到跨设备来源，视同你本人在这台机器上执行命令（仅本机来访日志留档）。",
	},
};

export function comparePeerPermissionLevels(
	left: PeerInstancePermissionLevel,
	right: PeerInstancePermissionLevel,
): number {
	return PEER_INSTANCE_PERMISSION_LEVEL_ORDER.indexOf(left) - PEER_INSTANCE_PERMISSION_LEVEL_ORDER.indexOf(right);
}

export function isPeerPermissionLevelUpgrade(
	current: PeerInstancePermissionLevel,
	target: PeerInstancePermissionLevel,
): boolean {
	return comparePeerPermissionLevels(target, current) > 0;
}

export interface PeerFailureReasonDiagnosis {
	title: string;
	detail: string;
	suggestedAction: string;
	severity: "warning" | "error";
}

export const PEER_REACHABILITY_FAILURE_REASON_DIAGNOSES: Readonly<
	Record<PeerInstanceReachabilityFailureReasonCode, PeerFailureReasonDiagnosis>
> = {
	local_tunnel_port_not_listening: {
		title: "本机转发端口未监听（本地隧道未启动）",
		detail: "本机回环转发端口无人监听，通常是 SSH / frpc / 中转隧道尚未启动或已退出，而非远端机器故障。",
		suggestedAction: "请检查本机中转隧道进程，或一键切换至 Tailscale / 其他备用端点。",
		severity: "warning",
	},
	tunnel_upstream_unreachable: {
		title: "本机隧道已监听，但远端上游不可达",
		detail: "本机转发端口接受了连接，但在穿透到远端所属实例时断开或超时。",
		suggestedAction: "请检查中转链路与远端机器网络，确认远端 Kanban 对端入口正在监听。",
		severity: "warning",
	},
	tls_certificate_mismatch: {
		title: "端到端 TLS 证书指纹不匹配（已安全阻断）",
		detail: "远端返回的证书 SHA-256 指纹与本机固定记录不一致。系统已阻断连接且不会自动切换，防止中间人攻击。",
		suggestedAction: "如对方主动轮换了自签证书，请核对新指纹后在「编辑端点与 TLS」中更新固定指纹，或重新配对。",
		severity: "error",
	},
	tls_handshake_failed: {
		title: "端到端 TLS 握手失败",
		detail: "无法完成 HTTPS / TLS 握手，可能是地址协议（http vs https）与对端监听模式不一致，或证书已过期。",
		suggestedAction: "请核对端点 URL 是否为 https://，并在所属设备确认对端入口 TLS 证书状态。",
		severity: "error",
	},
	remote_port_refused: {
		title: "远端端口拒绝连接",
		detail: "远端主机网络可达，但目标端口没有服务在监听。",
		suggestedAction: "请确认所属设备的 Kanban 正在运行，且已开启对端入口并监听对应端口。",
		severity: "warning",
	},
	connection_timeout: {
		title: "连接远端超时",
		detail: "在探测超时窗口内未收到应答，可能是远端机器休眠、离线或跨区链路拥塞。",
		suggestedAction: "等待远端唤醒或尝试切换至延迟更低的备用端点。",
		severity: "warning",
	},
	network_or_dns_unreachable: {
		title: "网络不可达或主机名无法解析",
		detail: "本机无法路由到该地址或 DNS 解析失败。",
		suggestedAction: "请检查本机网络连接、Tailscale 在线状态或端点主机名拼写。",
		severity: "warning",
	},
	access_token_rejected: {
		title: "访问令牌被拒绝（授权已撤销或失效）",
		detail: "所属实例拒绝了当前配对凭据，通常意味着该 Grant 已被撤销或令牌不匹配。",
		suggestedAction: "请在所属实例重新签发一次性配对码，并在本机重新配对（无需先删除也可覆盖）。",
		severity: "error",
	},
	protocol_version_mismatch: {
		title: "跨实例协议版本不兼容",
		detail: "两台设备的 Kanban 跨实例访问协议版本不一致，当前仅可读取部分只读目录信息。",
		suggestedAction: "请将两台设备上的 Cline Kanban 升级到兼容版本。",
		severity: "error",
	},
	peer_ingress_rejected: {
		title: "对端入口拒绝请求或实例身份不符",
		detail: "对端入口返回了拒绝响应，或该地址当前应答的不是最初配对的那台实例。",
		suggestedAction: "请核对端点地址与端口是否指向正确的 Kanban 实例。",
		severity: "error",
	},
	unknown_unreachable: {
		title: "所属实例暂时不可达",
		detail: "未能连接到所属实例，具体网络原因未能细化。",
		suggestedAction: "请点击「立即重检」或「探测全部端点」获取最新诊断。",
		severity: "warning",
	},
};

export function describePeerReachabilityFailureReasonCode(
	reasonCode: PeerInstanceReachabilityFailureReasonCode | null | undefined,
): PeerFailureReasonDiagnosis | null {
	if (!reasonCode) return null;
	return PEER_REACHABILITY_FAILURE_REASON_DIAGNOSES[reasonCode] ?? null;
}

export const PEER_ENDPOINT_KIND_OPTIONS: ReadonlyArray<{
	kind: PeerInstanceEndpointKind;
	label: string;
	description: string;
}> = [
	{
		kind: "local_tunnel",
		label: "本地转发隧道",
		description: "经本机 127.0.0.1 / localhost 隧道端口转发（如 frpc / SSH）",
	},
	{ kind: "tailnet_direct", label: "Tailscale 直连", description: "经 100.64.0.0/10 Tailnet 加密内网直连" },
	{ kind: "direct_network", label: "网络直连", description: "局域网或可达 IP / 域名直连" },
	{ kind: "custom", label: "自定义入口", description: "其他自定义入口地址" },
];

export function labelForPeerEndpointKind(kind: PeerInstanceEndpointKind | undefined): string {
	return PEER_ENDPOINT_KIND_OPTIONS.find((item) => item.kind === kind)?.label ?? "默认入口";
}

export function isLoopbackHostnameString(hostname: string): boolean {
	const normalized = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/gu, "");
	return normalized === "localhost" || normalized === "::1" || /^127\./u.test(normalized);
}

export function isTailnetHostnameString(hostname: string): boolean {
	const normalized = hostname
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/gu, "");
	const match = /^100\.(\d{1,3})\./u.exec(normalized);
	if (!match) return false;
	const secondOctet = Number(match[1]);
	return secondOctet >= 64 && secondOctet <= 127;
}

export function inferPeerIngressEndpointKindFromUrl(rawUrl: string): PeerInstanceEndpointKind {
	try {
		const host = new URL(rawUrl.trim()).hostname;
		if (isLoopbackHostnameString(host)) return "local_tunnel";
		if (isTailnetHostnameString(host)) return "tailnet_direct";
		return "direct_network";
	} catch {
		return "custom";
	}
}

export function defaultPeerIngressEndpointLabel(kind: PeerInstanceEndpointKind): string {
	if (kind === "local_tunnel") return "本地转发隧道";
	if (kind === "tailnet_direct") return "Tailscale 直连";
	if (kind === "direct_network") return "网络直连";
	return "默认入口";
}

export function labelForPeerStateTransport(transport: PeerInstanceStateTransport): string {
	if (transport === "state_stream_ws") return "状态流 WebSocket";
	if (transport === "http_polling") return "HTTP 轮询回退";
	return "未连接";
}

export function labelForPeerTransportSecurityMode(mode: PeerInstanceTransportSecurityMode): string {
	if (mode === "tls_pinned_cert") return "端到端 TLS（固定指纹）";
	if (mode === "tls_system_ca") return "HTTPS（系统 CA）";
	return "明文 HTTP";
}

const TLS_FINGERPRINT_64_HEX_PATTERN = /^[0-9a-f]{64}$/u;

export function normalizeTlsFingerprintInput(rawFingerprint: string): string | null {
	const normalized = rawFingerprint
		.trim()
		.replace(/^sha256:/iu, "")
		.replace(/[:\s-]+/gu, "")
		.toLowerCase();
	if (!TLS_FINGERPRINT_64_HEX_PATTERN.test(normalized)) {
		return null;
	}
	return normalized;
}

export function formatTlsFingerprintShort(fingerprint: string | null | undefined): string {
	if (!fingerprint) return "未固定";
	const clean = fingerprint.trim().toLowerCase();
	if (clean.length <= 16) return clean;
	return `${clean.slice(0, 8)}…${clean.slice(-8)}`;
}

export function formatTlsFingerprintColonSeparated(fingerprint: string): string {
	const clean = fingerprint.trim().toLowerCase();
	return clean.match(/.{1,2}/gu)?.join(":") ?? clean;
}

export type PeerPairingCodeNonSecretPreviewResult =
	| {
			ok: true;
			owningPersistentKanbanInstanceId: string;
			owningDisplayName: string;
			grantId: string;
			tlsCertificateSha256Fingerprint: string | null;
	  }
	| {
			ok: false;
			error: string;
	  };

function decodeBase64UrlToUtf8InBrowser(base64Url: string): string {
	const trimmed = base64Url.trim();
	if (!trimmed || /[^A-Za-z0-9_-]/u.test(trimmed)) {
		throw new Error("invalid_base64url");
	}
	const base64 = trimmed.replace(/-/gu, "+").replace(/_/gu, "/");
	const paddingLength = (4 - (base64.length % 4)) % 4;
	const binaryString = atob(`${base64}${"=".repeat(paddingLength)}`);
	const bytes = new Uint8Array(binaryString.length);
	for (let index = 0; index < binaryString.length; index += 1) {
		bytes[index] = binaryString.charCodeAt(index);
	}
	return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

// 浏览器端仅预览非敏感元数据（目标设备名、实例 ID、grantId、是否内置固定 TLS 指纹），绝不把 accessToken 暴露到状态对象中。
export function parsePeerPairingCodeNonSecretPreview(rawCode: string): PeerPairingCodeNonSecretPreviewResult {
	const trimmed = rawCode.trim();
	if (!trimmed) {
		return { ok: false, error: "请粘贴所属实例签发的一次性配对码。" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(decodeBase64UrlToUtf8InBrowser(trimmed));
	} catch {
		return { ok: false, error: "配对码格式无法解析：请确认完整复制了 base64url 字符串。" };
	}
	if (typeof parsed !== "object" || parsed === null) {
		return { ok: false, error: "配对码内容不合法。" };
	}
	const record = parsed as Record<string, unknown>;
	if (record.pairingCodeVersion !== 1) {
		return { ok: false, error: "不支持的配对码版本。" };
	}
	if (
		typeof record.owningPersistentKanbanInstanceId !== "string" ||
		!/^[a-z0-9]{12}$/u.test(record.owningPersistentKanbanInstanceId)
	) {
		return { ok: false, error: "配对码缺少合法的所属实例 ID。" };
	}
	if (typeof record.owningDisplayName !== "string" || !record.owningDisplayName.trim()) {
		return { ok: false, error: "配对码缺少所属实例显示名。" };
	}
	if (typeof record.grantId !== "string" || !record.grantId.trim()) {
		return { ok: false, error: "配对码缺少授权 ID。" };
	}
	if (typeof record.accessToken !== "string" || record.accessToken.length < 32) {
		return { ok: false, error: "配对码缺少有效的访问令牌载荷。" };
	}
	const rawFingerprint =
		typeof record.tlsCertificateSha256Fingerprint === "string" ? record.tlsCertificateSha256Fingerprint : null;
	const normalizedFingerprint = rawFingerprint ? normalizeTlsFingerprintInput(rawFingerprint) : null;
	if (rawFingerprint && !normalizedFingerprint) {
		return { ok: false, error: "配对码内置的 TLS 证书指纹格式不合法。" };
	}
	return {
		ok: true,
		owningPersistentKanbanInstanceId: record.owningPersistentKanbanInstanceId,
		owningDisplayName: record.owningDisplayName,
		grantId: record.grantId,
		tlsCertificateSha256Fingerprint: normalizedFingerprint,
	};
}

const SAFE_POSIX_UNQUOTED_SHELL_ARG_PATTERN = /^[A-Za-z0-9_./:@%+=,-]+$/u;
const SAFE_PEER_GRANT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/u;

export function quotePosixShellArgument(rawValue: string): string {
	const sanitized = rawValue.replace(/\p{Cc}+/gu, "");
	if (sanitized.length > 0 && SAFE_POSIX_UNQUOTED_SHELL_ARG_PATTERN.test(sanitized)) {
		return sanitized;
	}
	return `'${sanitized.replace(/'/gu, "'\\''")}'`;
}

export function isSafePeerGrantIdFormat(grantId: string | null | undefined): grantId is string {
	return typeof grantId === "string" && SAFE_PEER_GRANT_ID_PATTERN.test(grantId);
}

export function isWildcardListenHostString(host: string): boolean {
	const normalized = host
		.trim()
		.toLowerCase()
		.replace(/^\[|\]$/gu, "");
	return normalized === "0.0.0.0" || normalized === "::";
}

// 安全 CLI 配对命令模板：使用真实子命令 `kanban instance peer add`，始终走 --pairing-code-stdin
// （严禁把明文配对码放进命令行参数防 ps / shell history 泄露），并对所有动态参数做 POSIX shell 转义。
export function buildSafePeerPairCliCommand(options: {
	ingressBaseUrl?: string | null;
	endpointLabel?: string | null;
}): string {
	const rawUrl = options.ingressBaseUrl?.trim();
	const urlArg = rawUrl ? quotePosixShellArgument(rawUrl) : "'https://<对端入口地址>:<端口>'";
	const trimmedLabel = options.endpointLabel?.trim();
	const labelPart = trimmedLabel ? ` --label ${quotePosixShellArgument(trimmedLabel)}` : "";
	return `kanban instance peer add --url ${urlArg}${labelPart} --pairing-code-stdin`;
}

// 权限升级命令生成：对远端返回的 grantId 先做白名单格式校验再做 POSIX shell 转义，阻断恶意对端注入 shell 命令。
export function buildGrantUpgradeCliCommand(
	grantId: string | null | undefined,
	permissionLevel: PeerInstancePermissionLevel = "act_as_user",
): string | null {
	if (!isSafePeerGrantIdFormat(grantId)) {
		return null;
	}
	return `kanban instance grant set-permission --grant-id ${quotePosixShellArgument(grantId)} --permission ${permissionLevel}`;
}

export function buildSuggestedLocalIngressUrl(listener: PeerIngressListenerSettings | null): string | null {
	if (!listener) return null;
	const protocol = listener.tls && listener.tls.mode !== "none" ? "https" : "http";
	if (isWildcardListenHostString(listener.host)) {
		return `${protocol}://<本机可达IP或域名>:${listener.port}`;
	}
	const formattedHost =
		listener.host.includes(":") && !listener.host.startsWith("[") ? `[${listener.host}]` : listener.host;
	return `${protocol}://${formattedHost}:${listener.port}`;
}

// 供签发方（B）生成给来访方（A）参考的 CLI `--url`：
// - 通配地址（0.0.0.0 / ::）替换为可读占位符；
// - 回环地址（127.0.0.1 / localhost / ::1）提示填写来访端自己的本地隧道转发端口，避免直接照抄所属端端口连错。
export function buildSuggestedPeerPairCliUrl(listener: PeerIngressListenerSettings | null): string | null {
	if (!listener) return null;
	const protocol = listener.tls && listener.tls.mode !== "none" ? "https" : "http";
	if (isWildcardListenHostString(listener.host)) {
		return `${protocol}://<所属设备可达IP或域名>:${listener.port}`;
	}
	if (isLoopbackHostnameString(listener.host)) {
		return `${protocol}://127.0.0.1:<来访端本地隧道端口>`;
	}
	const formattedHost =
		listener.host.includes(":") && !listener.host.startsWith("[") ? `[${listener.host}]` : listener.host;
	return `${protocol}://${formattedHost}:${listener.port}`;
}

export function formatPeerTimestampRelativeZh(epochMs: number | null | undefined, nowEpochMs = Date.now()): string {
	if (epochMs == null) return "暂无记录";
	const diffSeconds = Math.max(0, Math.floor((nowEpochMs - epochMs) / 1000));
	if (diffSeconds < 10) return "刚刚";
	if (diffSeconds < 60) return `${diffSeconds} 秒前`;
	const diffMinutes = Math.floor(diffSeconds / 60);
	if (diffMinutes < 60) return `${diffMinutes} 分钟前`;
	const diffHours = Math.floor(diffMinutes / 60);
	if (diffHours < 24) return `${diffHours} 小时前`;
	const diffDays = Math.floor(diffHours / 24);
	return `${diffDays} 天前`;
}

export function formatPeerTimestampExactZh(epochMs: number | null | undefined): string {
	if (epochMs == null) return "—";
	return new Date(epochMs).toLocaleString();
}

export function describeIngressAccessLogEvent(entry: PeerIngressAccessLogEntry): string {
	if (entry.event === "terminal_connected") {
		return `接入任务终端 (${entry.terminalChannel ?? "io"})`;
	}
	if (entry.event === "terminal_disconnected") {
		const bytes = entry.terminalInboundByteCount;
		return `断开任务终端 (${entry.terminalChannel ?? "io"}${bytes != null ? ` · 上行 ${bytes} B` : ""})`;
	}
	return entry.procedurePath ?? "未知写操作";
}

export function formatDeclaredForwardedActorSummary(actor: Record<string, unknown> | null): string | null {
	if (!actor) return null;
	const category = typeof actor.actorCategory === "string" ? actor.actorCategory : null;
	const taskId =
		typeof actor.taskId === "string"
			? actor.taskId
			: typeof actor.kanbanBoardCardTaskId === "string"
				? actor.kanbanBoardCardTaskId
				: null;
	const workspaceId =
		typeof actor.workspaceId === "string"
			? actor.workspaceId
			: typeof actor.kanbanBoardCardWorkspaceId === "string"
				? actor.kanbanBoardCardWorkspaceId
				: null;
	if (taskId) {
		return workspaceId ? `对方自述：任务 ${taskId} (${workspaceId})` : `对方自述：任务 ${taskId}`;
	}
	if (category) {
		return `对方自述：${category}`;
	}
	return "对方自述：外部发起方";
}
