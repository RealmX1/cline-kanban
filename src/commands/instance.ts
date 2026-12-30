// `kanban instance …`：跨实例统一看板的实例级管理——本实例的持久身份与设置、签发给来访实例的 grant、
// 本实例已配对的所属实例。这些动作只经本机 runtime 的主端口执行，对端入口上一律不可用。
//
// 典型配对流程（A 要访问 B，单向）：
//   在 B 上：kanban instance settings --ingress-host <B 的可达地址> --ingress-port <端口>（立即生效）；
//           kanban instance grant issue --accessor-name A --permission read   → 输出一次性配对码
//   在 A 上：kanban instance peer add --url http://<B>:<端口> --pairing-code <配对码>
// 双向权限快捷流程（A ↔ B，经带外 SSH 管理通道）：
//   kanban instance grant status [--instance <name|id>]
//   kanban instance grant set-bidirectional-permission --instance <name|id> --permission <level> --peer-ssh <user@host>
//   kanban instance grant pair-bidirectional --peer-ssh <user@host> --permission <level>
// 撤权在 B 上执行 grant revoke，下一次请求即生效；B 的 runtime 停着时也能撤、能降档、能关入口。
// B 上 access-log 列出 A 做过的写操作与终端连接（标记一律记下，与 agent 能否看到来源无关）。

import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVEL_SUMMARIES,
	PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS,
	PEER_KANBAN_INSTANCE_ENDPOINT_SELECTION_MODES,
	PEER_KANBAN_INSTANCE_INGRESS_ENDPOINT_KINDS,
	type PeerKanbanInstanceAccessPermissionLevel,
	type PeerKanbanInstanceEndpointSelectionMode,
	type PeerKanbanInstanceIngressEndpointEntry,
	type PeerKanbanInstanceIngressEndpointKind,
	type PeerKanbanInstanceIngressTlsSettings,
	peerKanbanInstanceAccessPermissionLevelSchema,
	peerKanbanInstanceEndpointSelectionModeSchema,
	peerKanbanInstanceIngressEndpointKindSchema,
} from "../core/peer-kanban-instance-access-contract";
import {
	revokeIssuedPeerKanbanInstanceAccessGrant,
	setIssuedPeerKanbanInstanceAccessGrantPermissionLevel,
} from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import {
	defaultLabelForPeerKanbanInstanceIngressEndpointKind,
	inferPeerKanbanInstanceIngressEndpointKind,
	listPairedPeerKanbanInstances,
	normalizePeerKanbanInstanceIngressBaseUrl,
	normalizePeerKanbanInstanceIngressEndpointId,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { readRecentPeerKanbanInstanceIngressAccessLogEntries } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { isRuntimeConnectionRefusedTransportError } from "./cli-runtime-request-retry-while-kanban-runtime-restarts";
import {
	type BidirectionalGrantLocalAdapter,
	buildUnidirectionalGrantDirectionalityMetadata,
	executePairBidirectional,
	executeSetBidirectionalPermission,
	inspectBidirectionalPeerGrantStatus,
	PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
	PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT,
	runRemoteKanbanCommandViaSsh,
} from "./instance-grant-directionality-and-bidirectional-setup";
import { createRuntimeTrpcClient } from "./task";

async function runInstanceCommand(run: () => Promise<unknown>) {
	try {
		const result = await run();
		const record = (result ?? {}) as Record<string, unknown>;
		const explicitOk = typeof record.ok === "boolean" ? record.ok : true;
		if (!explicitOk) {
			process.exitCode = 1;
		}
		process.stdout.write(`${JSON.stringify({ ok: explicitOk, ...record }, null, 2)}\n`);
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`,
		);
		process.exitCode = 1;
	}
}

async function readTextFromStdin(): Promise<string> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
	}
	return Buffer.concat(chunks).toString("utf8").trim();
}

function parsePermissionLevel(value: string): PeerKanbanInstanceAccessPermissionLevel {
	const parsed = peerKanbanInstanceAccessPermissionLevelSchema.safeParse(value);
	if (!parsed.success)
		throw new Error(`--permission 只接受 ${PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS.join("、")}。`);
	return parsed.data;
}

const PERMISSION_OPTION_HELP = PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS.map(
	(level) => `${level}（${PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVEL_SUMMARIES[level]}）`,
).join("；");

function parseBooleanOption(optionName: string, value: string): boolean {
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error(`${optionName} 只接受 true 或 false。`);
}

function parseEndpointKind(value: string): PeerKanbanInstanceIngressEndpointKind {
	const parsed = peerKanbanInstanceIngressEndpointKindSchema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`--kind 只接受 ${PEER_KANBAN_INSTANCE_INGRESS_ENDPOINT_KINDS.join("、")}。`);
	}
	return parsed.data;
}

function parseEndpointSelectionMode(value: string): PeerKanbanInstanceEndpointSelectionMode {
	const parsed = peerKanbanInstanceEndpointSelectionModeSchema.safeParse(value);
	if (!parsed.success) {
		throw new Error(`--mode 只接受 ${PEER_KANBAN_INSTANCE_ENDPOINT_SELECTION_MODES.join("、")}。`);
	}
	return parsed.data;
}

function parseIngressTlsOptions(options: {
	ingressTls?: string;
	ingressTlsCert?: string;
	ingressTlsKey?: string;
}): PeerKanbanInstanceIngressTlsSettings | undefined {
	if (options.ingressTls === undefined && !options.ingressTlsCert && !options.ingressTlsKey) {
		return undefined;
	}
	const mode = (options.ingressTls ?? "custom-files").trim().toLowerCase();
	if (mode === "none") {
		if (options.ingressTlsCert || options.ingressTlsKey) {
			throw new Error("--ingress-tls none 不能与 --ingress-tls-cert / --ingress-tls-key 同时使用。");
		}
		return { mode: "none" };
	}
	if (mode === "self-signed" || mode === "self_signed") {
		if (options.ingressTlsCert || options.ingressTlsKey) {
			throw new Error("--ingress-tls self-signed 不能与 --ingress-tls-cert / --ingress-tls-key 同时使用。");
		}
		return { mode: "self_signed" };
	}
	if (mode === "custom-files" || mode === "custom_files") {
		if (!options.ingressTlsCert || !options.ingressTlsKey) {
			throw new Error("--ingress-tls custom-files 必须同时提供 --ingress-tls-cert 与 --ingress-tls-key。");
		}
		return {
			mode: "custom_files",
			certFilePath: options.ingressTlsCert,
			keyFilePath: options.ingressTlsKey,
		};
	}
	throw new Error("--ingress-tls 只接受 none、self-signed 或 custom-files。");
}

function generateEndpointIdFromUrlAndExisting(
	baseUrl: string,
	kind: PeerKanbanInstanceIngressEndpointKind,
	existingIds: ReadonlySet<string>,
): string {
	const base =
		kind === "local_tunnel"
			? "tunnel"
			: kind === "tailnet_direct"
				? "tailscale"
				: new URL(baseUrl).hostname.toLowerCase().replace(/[^a-z0-9]+/gu, "-") || "endpoint";
	const prefix = base.slice(0, 32) || "endpoint";
	if (!existingIds.has(prefix)) return prefix;
	for (let suffix = 2; suffix < 1000; suffix += 1) {
		const candidate = `${prefix}-${suffix}`;
		if (!existingIds.has(candidate)) return candidate;
	}
	return `${prefix}-${Date.now().toString(36).slice(-6)}`;
}

const client = () => createRuntimeTrpcClient(null, { retryWhileKanbanRuntimeRestarts: false });

function createLocalRuntimeBidirectionalGrantAdapter(): BidirectionalGrantLocalAdapter {
	return {
		getLocalInstanceOverview: () => client().peerInstanceAccess.getLocalInstanceOverview.query(),
		listGrants: async () => (await client().peerInstanceAccess.listGrants.query()).grants,
		listPairedPeers: async () => (await client().peerInstanceAccess.listPairedPeers.query()).peers,
		checkPairedPeer: (instance) => client().peerInstanceAccess.checkPairedPeer.query({ instance }),
		issueGrant: (input) => client().peerInstanceAccess.issueGrant.mutate(input),
		setGrantPermissionLevel: (input) => client().peerInstanceAccess.setGrantPermissionLevel.mutate(input),
		revokeGrant: (input) => client().peerInstanceAccess.revokeGrant.mutate(input),
		pairWithOwningInstance: (input) => client().peerInstanceAccess.pairWithOwningInstance.mutate(input),
		updateLocalInstanceSettings: (patch) => client().peerInstanceAccess.updateLocalInstanceSettings.mutate(patch),
	};
}

export async function resolvePeerAddPairingCodeFromCliOptions(
	options: { pairingCode?: string; pairingCodeFile?: string; pairingCodeStdin?: boolean },
	dependencies: { readStdinText?: () => Promise<string>; readFileText?: (path: string) => Promise<string> } = {},
): Promise<string> {
	const providedSources =
		Number(options.pairingCode !== undefined) +
		Number(options.pairingCodeFile !== undefined) +
		Number(Boolean(options.pairingCodeStdin));
	if (providedSources !== 1) {
		throw new Error("--pairing-code、--pairing-code-file 与 --pairing-code-stdin 必须且只能给出一个。");
	}
	const pairingCode =
		options.pairingCodeFile !== undefined
			? (await (dependencies.readFileText ?? ((path) => readFile(path, "utf8")))(options.pairingCodeFile)).trim()
			: options.pairingCodeStdin
				? (await (dependencies.readStdinText ?? readTextFromStdin)()).trim()
				: (options.pairingCode ?? "").trim();
	if (!pairingCode) {
		throw new Error("配对码不能为空。");
	}
	return pairingCode;
}

export function registerInstanceCommand(program: Command) {
	const instance = program
		.command("instance")
		.description(
			"跨实例统一看板的实例级管理：本实例身份与设置、单向/双向访问授权（grant）、已配对的所属实例（peer）。",
		)
		.addHelpText(
			"after",
			`\n【授权方向提示】跨实例 grant 默认单向；调整权限前若未明确是单向还是双向（或单向时谁授予谁权限），请先向用户确认，详见 \`kanban instance grant --help\`。\n`,
		);

	instance
		.command("show")
		.description("显示本实例的持久身份、跨实例设置和对端入口的实际监听状态。")
		.action(async () => runInstanceCommand(() => client().peerInstanceAccess.getLocalInstanceOverview.query()));

	instance
		.command("set-name")
		.description("修改本实例的显示名（持久实例 ID 不变）。")
		.requiredOption("--name <name>", "显示在其他实例看板上的设备名。")
		.action(async (options: { name: string }) =>
			runInstanceCommand(() =>
				client().peerInstanceAccess.setLocalInstanceDisplayName.mutate({ displayName: options.name }),
			),
		);

	instance
		.command("settings")
		.description("修改本实例的跨实例设置，立即生效；用 show 核对对端入口的实际监听状态。")
		.option(
			"--accepts-delegations <true|false>",
			"允许已配对且具备 operate 权限的实例使用本机 Claude 执行委派，默认关闭。",
		)
		.option("--accepts-new-tasks <true|false>", "是否允许来访实例在本实例上新建任务（与访问权限相互独立）。")
		.option(
			"--releases-tasks <true|false>",
			"是否允许来访实例把本实例上的任务认领走（连同工作树、会话与执行权迁到对方；与访问权限相互独立，默认关）。",
		)
		.option(
			"--accepts-file-transfers <true|false>",
			"是否允许已配对实例向本实例受管只读 Inbox 推送文件（与访问权限相互独立，默认关）。",
		)
		.option(
			"--ingress-host <host>",
			"对端入口监听地址，例如本机的 tailnet IP 或 127.0.0.1；须与 --ingress-port 同时给出。",
		)
		.option("--ingress-port <port>", "对端入口监听端口。")
		.option(
			"--ingress-tls <mode>",
			"对端入口端到端 TLS 模式：none（明文 HTTP）、self-signed（自动生成自签证书并写入配对码指纹）或 custom-files。",
		)
		.option("--ingress-tls-cert <path>", "custom-files 模式下的 PEM 证书文件路径。")
		.option("--ingress-tls-key <path>", "custom-files 模式下的 PEM 私钥文件路径。")
		.option("--disable-ingress", "关闭对端入口。")
		.action(
			async (options: {
				acceptsNewTasks?: string;
				acceptsDelegations?: string;
				releasesTasks?: string;
				acceptsFileTransfers?: string;
				ingressHost?: string;
				ingressPort?: string;
				ingressTls?: string;
				ingressTlsCert?: string;
				ingressTlsKey?: string;
				disableIngress?: boolean;
			}) =>
				runInstanceCommand(async () => {
					const tls = parseIngressTlsOptions(options);
					if (options.disableIngress && (options.ingressHost || options.ingressPort || tls)) {
						throw new Error(
							"--disable-ingress 不能与 --ingress-host / --ingress-port / --ingress-tls 同时使用。",
						);
					}
					if (Boolean(options.ingressHost) !== Boolean(options.ingressPort)) {
						throw new Error("--ingress-host 与 --ingress-port 必须同时给出。");
					}
					const ingressPort = options.ingressPort ? Number.parseInt(options.ingressPort, 10) : null;
					if (ingressPort !== null && !(ingressPort >= 1 && ingressPort <= 65535)) {
						throw new Error("--ingress-port 必须是 1-65535 的整数。");
					}
					let ingressListenerPatch:
						| { ingressListener: null }
						| { ingressListener: { host: string; port: number; tls?: PeerKanbanInstanceIngressTlsSettings } }
						| { ingressListenerTls: PeerKanbanInstanceIngressTlsSettings }
						| Record<string, never> = {};
					if (options.disableIngress) {
						ingressListenerPatch = { ingressListener: null };
					} else if (options.ingressHost && ingressPort !== null) {
						// 未显式传 --ingress-tls 时省略 tls 字段，由服务端在文件锁内原子保留既有 TLS 设置，杜绝并发改端口覆盖刚启用的 TLS。
						ingressListenerPatch = {
							ingressListener: {
								host: options.ingressHost,
								port: ingressPort,
								...(tls !== undefined ? { tls } : {}),
							},
						};
					} else if (tls) {
						// 仅切换现有入口的 TLS 模式时提交原子 TLS 补丁，由文件锁内保留最新 host/port（兼容在线与离线回退）。
						ingressListenerPatch = { ingressListenerTls: tls };
					}
					const patch = {
						...(options.acceptsDelegations === undefined
							? {}
							: { acceptsDelegations: parseBooleanOption("--accepts-delegations", options.acceptsDelegations) }),
						...(options.acceptsNewTasks === undefined
							? {}
							: {
									acceptsNewTasksFromPeerInstances: parseBooleanOption(
										"--accepts-new-tasks",
										options.acceptsNewTasks,
									),
								}),
						...(options.releasesTasks === undefined
							? {}
							: {
									releasesTasksToPeerInstances: parseBooleanOption("--releases-tasks", options.releasesTasks),
								}),
						...(options.acceptsFileTransfers === undefined
							? {}
							: {
									acceptsPeerFileTransfers: parseBooleanOption(
										"--accepts-file-transfers",
										options.acceptsFileTransfers,
									),
								}),
						...ingressListenerPatch,
					};
					try {
						return await client().peerInstanceAccess.updateLocalInstanceSettings.mutate(patch);
					} catch (error) {
						// 关掉入口、关掉「接收新任务」不能因为 runtime 没在跑而做不了。离线写入与 runtime 用同一份
						// schema 校验和同一把文件锁；runtime 下次启动时按新设置起（或不起）入口。
						if (!isRuntimeConnectionRefusedTransportError(error)) throw error;
						return {
							settings: await updatePeerKanbanInstanceAccessLocalSettings(patch),
							updatedWhileKanbanRuntimeWasNotRunning: true,
						};
					}
				}),
		);

	const tlsCommand = instance.command("tls").description("管理本实例对端入口的端到端 TLS 自签证书。");
	tlsCommand
		.command("rotate")
		.description("重新生成本机对端入口的自签 TLS 证书并立即生效；已配对来访方需更新固定指纹或重新配对。")
		.action(async () =>
			runInstanceCommand(() => client().peerInstanceAccess.rotateSelfSignedIngressTlsCertificate.mutate()),
		);

	instance
		.command("projects")
		.description("列出已配对实例上的项目（项目 ID 带实例限定）；离线实例给出上次成功读取的结果和时间。")
		.option("--instance <name|id>", "只看一个实例。")
		.action(async (options: { instance?: string }) =>
			runInstanceCommand(async () => {
				const { catalogs } = await client().peerInstanceAccess.listPeerProjectCatalogs.query(
					options.instance ? { instance: options.instance } : undefined,
				);
				// 整体只在「没有任何实例可达」时算失败；部分实例离线如实列出，不让一台离线挡住其他实例的结果。
				const unreachable = catalogs.filter((catalog) => catalog.reachability.status !== "reachable");
				if (catalogs.length > 0 && unreachable.length === catalogs.length) process.exitCode = 1;
				return {
					instancesNotReturningCurrentData: unreachable.map((catalog) => ({
						persistentKanbanInstanceId: catalog.peer.persistentKanbanInstanceId,
						displayName: catalog.peer.displayName,
						reachability: catalog.reachability,
						lastSuccessfulReadAtEpochMs: catalog.lastSuccessfulReadAtEpochMs,
					})),
					instances: catalogs.map((catalog) => ({
						persistentKanbanInstanceId: catalog.peer.persistentKanbanInstanceId,
						displayName: catalog.peer.displayName,
						reachability: catalog.reachability,
						lastSuccessfulReadAtEpochMs: catalog.lastSuccessfulReadAtEpochMs,
						projectsAreFromLastSuccessfulRead: catalog.projectsAreFromLastSuccessfulRead,
						// 这次读取时所属实例给本实例的档位与「接收新任务」开关；握手没成功时为 null。
						owningInstanceAdvertisedAccess: catalog.owningInstanceAdvertisedAccess,
						projects: catalog.projects.map((project) => ({
							qualifiedWorkspaceId: project.id,
							workspaceIdOnOwningInstance: project.id.slice(project.id.indexOf("~") + 1),
							name: project.name,
							pathOnOwningInstance: project.path,
							taskCounts: project.taskCounts,
						})),
					})),
				};
			}),
		);

	const grant = instance
		.command("grant")
		.description(
			"跨实例访问授权：单向 grant 管理（本实例 → 来访实例）与同级双向权限快捷入口（status / set-bidirectional-permission / pair-bidirectional）。",
		)
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`);
	grant
		.command("status")
		.description("并列查看「本实例 → 对端」与「对端 → 本实例」的双向权限档位、实例开关及对称性。")
		.option("--instance <name|id>", "只看指定对端实例（显示名或持久实例 ID）。")
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`)
		.action(async (options: { instance?: string }) =>
			runInstanceCommand(() =>
				inspectBidirectionalPeerGrantStatus(createLocalRuntimeBidirectionalGrantAdapter(), {
					instance: options.instance,
				}),
			),
		);
	grant
		.command("issue")
		.description("[单向：本实例 → 来访实例] 签发一个 grant，输出一次性配对码（含令牌明文，只显示这一次）。")
		.requiredOption("--accessor-name <name>", "来访实例的名称，便于日后辨认和撤销。")
		.requiredOption("--permission <level>", `逐级包含：${PERMISSION_OPTION_HELP}。`)
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`)
		.action(async (options: { accessorName: string; permission: string }) =>
			runInstanceCommand(async () => {
				const issued = await client().peerInstanceAccess.issueGrant.mutate({
					accessorDisplayName: options.accessorName,
					permissionLevel: parsePermissionLevel(options.permission),
				});
				const overview = await client()
					.peerInstanceAccess.getLocalInstanceOverview.query()
					.catch(() => null);
				return {
					...issued,
					directionality: buildUnidirectionalGrantDirectionalityMetadata({
						action: "issue",
						localIdentity: overview
							? {
									persistentKanbanInstanceId: overview.identity.persistentKanbanInstanceId,
									displayName: overview.identity.displayName,
								}
							: null,
						grant: issued.grant,
					}),
				};
			}),
		);
	grant
		.command("list")
		.description("[单向：本实例 → 来访实例] 列出本实例签发过的 grant（不含令牌；查看双向请用 grant status）。")
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`)
		.action(async () =>
			runInstanceCommand(async () => {
				const { grants } = await client().peerInstanceAccess.listGrants.query();
				return {
					directionality: {
						scope: "unidirectional_issued_by_local_instance_only" as const,
						note: "此列表仅包含「本实例授给来访实例」的 grant，不含对方授给本机的权限；查看双向请执行 `kanban instance grant status`。",
						agentConfirmationGuidance: PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
					},
					grants: grants.map((issuedGrant) => ({
						...issuedGrant,
						permissionLevelSummary:
							PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVEL_SUMMARIES[issuedGrant.permissionLevel],
					})),
				};
			}),
		);
	grant
		.command("set-permission")
		.description(
			"[单向：仅本实例 → 来访实例] 调整本实例签发的一个 grant 权限档位，不改动反向授权；下一次请求即生效。",
		)
		.requiredOption("--grant-id <id>", "本实例签发给来访方的 grant 身份。")
		.requiredOption("--permission <level>", `逐级包含：${PERMISSION_OPTION_HELP}。`)
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`)
		.action(async (options: { grantId: string; permission: string }) =>
			runInstanceCommand(async () => {
				const permissionLevel = parsePermissionLevel(options.permission);
				try {
					const updated = await client().peerInstanceAccess.setGrantPermissionLevel.mutate({
						grantId: options.grantId,
						permissionLevel,
					});
					const [overview, pairedPeersResponse] = await Promise.all([
						client()
							.peerInstanceAccess.getLocalInstanceOverview.query()
							.catch(() => null),
						client()
							.peerInstanceAccess.listPairedPeers.query()
							.catch(() => null),
					]);
					return {
						...updated,
						directionality: buildUnidirectionalGrantDirectionalityMetadata({
							action: "set_permission",
							localIdentity: overview
								? {
										persistentKanbanInstanceId: overview.identity.persistentKanbanInstanceId,
										displayName: overview.identity.displayName,
									}
								: null,
							grant: updated.grant,
							pairedPeers: pairedPeersResponse?.peers ?? [],
						}),
					};
				} catch (error) {
					// 与 revoke 相同：降档不能等 runtime 起来才能做。
					if (!isRuntimeConnectionRefusedTransportError(error)) throw error;
					const grantRecord = await setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(
						options.grantId,
						permissionLevel,
					);
					const pairedPeers = await listPairedPeerKanbanInstances().catch(() => []);
					return {
						grant: grantRecord,
						changedWhileKanbanRuntimeWasNotRunning: true,
						directionality: buildUnidirectionalGrantDirectionalityMetadata({
							action: "set_permission",
							localIdentity: null,
							grant: grantRecord,
							pairedPeers,
						}),
					};
				}
			}),
		);
	grant
		.command("set-bidirectional-permission")
		.description(
			"[双向快捷入口：本实例 ↔ 对端实例] 同步调整已双向配对实例的两端权限档位；经 --peer-ssh 自动执行两端并握手复核，不带 --peer-ssh 时只读输出两端现状与可执行命令（绝不单边静默修改）。",
		)
		.requiredOption("--instance <name|id>", "已配对对端实例的显示名或持久实例 ID。")
		.requiredOption("--permission <level>", `双向同步目标档位（逐级包含）：${PERMISSION_OPTION_HELP}。`)
		.option("--peer-ssh <target>", "对端实例的 SSH 目标（如 user@100.x.y.z 或 ~/.ssh/config 主机别名）。")
		.option("--peer-kanban-bin <path>", "远端 kanban 可执行文件路径（省略时自动探测 PATH 与运行时绑定 CLI）。")
		.option("--local-grant-id <id>", "当本机对同一对端存在多条未撤销绑定 grant 时，显式指定本机侧 grant ID。")
		.option(
			"--accepts-new-tasks <true|false>",
			"可选：同时在两端设置实例级「接收新任务」开关（影响每台实例的所有已配对设备）。",
		)
		.option(
			"--releases-tasks <true|false>",
			"可选：同时在两端设置实例级「允许跨实例认领迁出」开关（影响每台实例的所有已配对设备）。",
		)
		.option("--dry-run", "只读预览两端当前/目标权限与将执行的命令（仅做只读握手探测，不修改任何权限或设置）。")
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`)
		.action(
			async (options: {
				instance: string;
				permission: string;
				peerSsh?: string;
				peerKanbanBin?: string;
				localGrantId?: string;
				acceptsNewTasks?: string;
				releasesTasks?: string;
				dryRun?: boolean;
			}) =>
				runInstanceCommand(() =>
					executeSetBidirectionalPermission(
						createLocalRuntimeBidirectionalGrantAdapter(),
						runRemoteKanbanCommandViaSsh,
						{
							instance: options.instance,
							permissionLevel: parsePermissionLevel(options.permission),
							peerSsh: options.peerSsh,
							peerKanbanBin: options.peerKanbanBin,
							localGrantId: options.localGrantId,
							...(options.acceptsNewTasks === undefined
								? {}
								: { acceptsNewTasks: parseBooleanOption("--accepts-new-tasks", options.acceptsNewTasks) }),
							...(options.releasesTasks === undefined
								? {}
								: { releasesTasks: parseBooleanOption("--releases-tasks", options.releasesTasks) }),
							dryRun: Boolean(options.dryRun),
						},
					),
				),
		);
	grant
		.command("pair-bidirectional")
		.description(
			"[双向快捷入口：本实例 ↔ 对端实例] 经 --peer-ssh 一步完成双方配对与双向授权（或补齐仅单向配对的缺失方向；配对码经 stdin 传输不落远端命令参数）。",
		)
		.requiredOption("--peer-ssh <target>", "对端实例的 SSH 目标（如 user@100.x.y.z 或 ~/.ssh/config 主机别名）。")
		.requiredOption("--permission <level>", `双向初始档位（逐级包含）：${PERMISSION_OPTION_HELP}。`)
		.option("--local-ingress-url <url>", "供对端访问本机的对端入口 URL（本机监听非回环地址时自动推导）。")
		.option("--peer-ingress-url <url>", "供本机访问对端的对端入口 URL（对端监听非回环地址时自动推导）。")
		.option("--peer-kanban-bin <path>", "远端 kanban 可执行文件路径（省略时自动探测 PATH 与运行时绑定 CLI）。")
		.option(
			"--accepts-new-tasks <true|false>",
			"可选：同时在两端设置实例级「接收新任务」开关（影响每台实例的所有已配对设备）。",
		)
		.option(
			"--releases-tasks <true|false>",
			"可选：同时在两端设置实例级「允许跨实例认领迁出」开关（影响每台实例的所有已配对设备）。",
		)
		.option("--dry-run", "只读预览将建立/对齐的双向配对计划，不做任何修改。")
		.addHelpText("after", `${PEER_KANBAN_INSTANCE_GRANT_HELP_AFTER_TEXT}\n`)
		.action(
			async (options: {
				peerSsh: string;
				permission: string;
				localIngressUrl?: string;
				peerIngressUrl?: string;
				peerKanbanBin?: string;
				acceptsNewTasks?: string;
				releasesTasks?: string;
				dryRun?: boolean;
			}) =>
				runInstanceCommand(() =>
					executePairBidirectional(createLocalRuntimeBidirectionalGrantAdapter(), runRemoteKanbanCommandViaSsh, {
						peerSsh: options.peerSsh,
						permissionLevel: parsePermissionLevel(options.permission),
						localIngressUrl: options.localIngressUrl,
						peerIngressUrl: options.peerIngressUrl,
						peerKanbanBin: options.peerKanbanBin,
						...(options.acceptsNewTasks === undefined
							? {}
							: { acceptsNewTasks: parseBooleanOption("--accepts-new-tasks", options.acceptsNewTasks) }),
						...(options.releasesTasks === undefined
							? {}
							: { releasesTasks: parseBooleanOption("--releases-tasks", options.releasesTasks) }),
						dryRun: Boolean(options.dryRun),
					}),
				),
		);
	grant
		.command("revoke")
		.description(
			"[单向] 撤销本实例签发的一个 grant，下一次请求即生效且不可恢复；本机 runtime 未运行时直接改写授权文件。",
		)
		.requiredOption("--grant-id <id>", "grant 身份。")
		.action(async (options: { grantId: string }) =>
			runInstanceCommand(async () => {
				try {
					return await client().peerInstanceAccess.revokeGrant.mutate({ grantId: options.grantId });
				} catch (error) {
					// 撤权不能因为 runtime 没在跑而做不了：授权文件带文件锁，入口每次鉴权都重新读它。
					if (!isRuntimeConnectionRefusedTransportError(error)) throw error;
					return {
						grant: await revokeIssuedPeerKanbanInstanceAccessGrant(options.grantId),
						revokedWhileKanbanRuntimeWasNotRunning: true,
					};
				}
			}),
		);

	instance
		.command("access-log")
		.description(
			"本实例作为所属实例，其他实例经对端入口做过的写操作与终端连接（新的在前）。直接读本机文件，runtime 未运行时也能查。",
		)
		.option("--limit <count>", "最多列出多少条。", "50")
		.action(async (options: { limit: string }) =>
			runInstanceCommand(async () => {
				const limit = Number.parseInt(options.limit, 10);
				if (!Number.isInteger(limit) || limit < 1 || limit > 10_000)
					throw new Error("--limit 只接受 1 到 10000 的整数。");
				return { entries: await readRecentPeerKanbanInstanceIngressAccessLogEntries({ limit }) };
			}),
		);

	const peer = instance.command("peer").description("本实例作为来访实例，已配对、可以访问的所属实例。");
	peer
		.command("add")
		.description("用所属实例签发的配对码完成配对。")
		.requiredOption("--url <url>", "所属实例对端入口的地址，例如 https://127.0.0.1:13611 或 http://100.x.y.z:3611。")
		.option("--pairing-code <code>", "配对码。")
		.option("--pairing-code-file <path>", "从文件读取配对码，避免它出现在 shell 历史里。")
		.option("--pairing-code-stdin", "从标准输入读取配对码，避免它出现在命令参数或进程列表里。")
		.option("--endpoint-id <id>", "首条端点的自定义 ID（默认 primary）。")
		.option("--label <label>", "首条端点的显示名（例如「ZoroCloud 隧道」或「Tailscale 直连」）。")
		.option("--kind <kind>", `端点类型：${PEER_KANBAN_INSTANCE_INGRESS_ENDPOINT_KINDS.join("、")}。`)
		.option("--tls-fingerprint <sha256>", "显式指定所属实例的 TLS 证书 SHA-256 指纹（配对码已含时会自动固定）。")
		.action(
			async (options: {
				url: string;
				pairingCode?: string;
				pairingCodeFile?: string;
				pairingCodeStdin?: boolean;
				endpointId?: string;
				label?: string;
				kind?: string;
				tlsFingerprint?: string;
			}) =>
				runInstanceCommand(async () => {
					const pairingCode = await resolvePeerAddPairingCodeFromCliOptions(options);
					return await client().peerInstanceAccess.pairWithOwningInstance.mutate({
						ingressBaseUrl: options.url,
						pairingCode,
						...(options.endpointId ? { endpointId: options.endpointId } : {}),
						...(options.label ? { endpointLabel: options.label } : {}),
						...(options.kind ? { endpointKind: parseEndpointKind(options.kind) } : {}),
						...(options.tlsFingerprint ? { tlsCertificateSha256Fingerprint: options.tlsFingerprint } : {}),
					});
				}),
		);
	peer
		.command("list")
		.description("列出已配对的所属实例（不含令牌）。")
		.action(async () => runInstanceCommand(() => client().peerInstanceAccess.listPairedPeers.query()));
	peer
		.command("status")
		.description("列出已配对实例的实时连接状态、活跃端点、通道类型与细粒度故障归因。")
		.action(async () => runInstanceCommand(() => client().peerInstanceAccess.listPairedPeersWithLiveStatus.query()));
	const loadPeerWithLiveStatusForEndpointMutation = async (instanceNameOrId: string) => {
		const { peers } = await client().peerInstanceAccess.listPairedPeersWithLiveStatus.query();
		const wanted = instanceNameOrId.trim();
		const byId = peers.find((item) => item.peer.persistentKanbanInstanceId === wanted);
		if (byId) return byId;
		const byName = peers.filter((item) => item.peer.displayName.toLowerCase() === wanted.toLowerCase());
		if (byName.length === 1 && byName[0]) return byName[0];
		if (byName.length > 1) throw new Error(`有 ${byName.length} 个已配对实例都叫「${wanted}」，请改用实例 ID。`);
		throw new Error(`没有名为或 ID 为「${wanted}」的已配对实例；用 kanban instance peer list 查看。`);
	};

	const loadPeerForEndpointMutation = async (instanceNameOrId: string) =>
		(await loadPeerWithLiveStatusForEndpointMutation(instanceNameOrId)).peer;

	peer
		.command("set-url")
		.description("免重配对修改已配对实例的当前入口地址（保留既有 grant 令牌与离线缓存）。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.requiredOption("--url <url>", "新的入口地址，例如 https://127.0.0.1:13611 或 https://100.96.53.77:3611。")
		.option(
			"--endpoint <id>",
			"要修改的端点 ID（省略时修改当前运行态活跃端点；指定备用端点时不会改变当前活跃端点）。",
		)
		.option("--tls-fingerprint <sha256>", "可选：同时更新固定的 TLS 证书 SHA-256 指纹。")
		.option("--allow-insecure-http-downgrade", "显式允许解除 TLS 指纹固定并改用明文 http://。")
		.option("--skip-verify", "跳过握手核验（用于离线修改配置）。")
		.action(
			async (options: {
				instance: string;
				url: string;
				endpoint?: string;
				tlsFingerprint?: string;
				allowInsecureHttpDowngrade?: boolean;
				skipVerify?: boolean;
			}) =>
				runInstanceCommand(async () => {
					const normalizedUrl = normalizePeerKanbanInstanceIngressBaseUrl(options.url);
					const liveStatus = await loadPeerWithLiveStatusForEndpointMutation(options.instance);
					const matched = liveStatus.peer;
					const currentEndpoints: PeerKanbanInstanceIngressEndpointEntry[] =
						matched.ingressEndpoints && matched.ingressEndpoints.length > 0
							? matched.ingressEndpoints
							: [
									{
										id: matched.activeIngressEndpointId ?? "default",
										label: defaultLabelForPeerKanbanInstanceIngressEndpointKind(
											inferPeerKanbanInstanceIngressEndpointKind(matched.ingressBaseUrl),
										),
										baseUrl: matched.ingressBaseUrl,
										kind: inferPeerKanbanInstanceIngressEndpointKind(matched.ingressBaseUrl),
									},
								];
					const [firstEndpoint] = currentEndpoints;
					const explicitEndpointId = options.endpoint
						? normalizePeerKanbanInstanceIngressEndpointId(options.endpoint)
						: undefined;
					// 省略 --endpoint 时优先取当前运行态真实生效端点（含 auto_failover 后的活跃端点），避免改错端点。
					const targetEndpointId =
						explicitEndpointId ??
						liveStatus.activeIngressEndpointId ??
						matched.activeIngressEndpointId ??
						firstEndpoint?.id;
					if (!targetEndpointId || !currentEndpoints.some((entry) => entry.id === targetEndpointId)) {
						throw new Error(`端点 ID「${targetEndpointId ?? ""}」不存在。`);
					}
					const nextEndpoints = currentEndpoints.map((entry) =>
						entry.id === targetEndpointId
							? {
									...entry,
									baseUrl: normalizedUrl,
									kind:
										entry.kind === "custom"
											? "custom"
											: inferPeerKanbanInstanceIngressEndpointKind(normalizedUrl),
								}
							: entry,
					);
					return await client().peerInstanceAccess.updatePairedPeerEndpoints.mutate({
						instance: matched.persistentKanbanInstanceId,
						ingressEndpoints: nextEndpoints,
						// 显式指定修改备用端点时保留原活跃端点；省略 --endpoint 编辑当前活跃端点时将它设为活跃端点。
						...(explicitEndpointId === undefined ? { activeIngressEndpointId: targetEndpointId } : {}),
						...(options.tlsFingerprint !== undefined
							? { tlsCertificateSha256Fingerprint: options.tlsFingerprint }
							: {}),
						...(options.allowInsecureHttpDowngrade ? { allowInsecureHttpDowngrade: true } : {}),
						...(options.skipVerify ? { skipHandshakeVerification: true } : {}),
					});
				}),
		);

	const endpoints = peer
		.command("endpoints")
		.description("管理单个已配对实例的多个候选入口端点（例如 ZoroCloud 隧道 + Tailscale 直连）与切换模式。");

	endpoints
		.command("list")
		.description("查看指定已配对实例的全部候选端点与当前切换模式。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.action(async (options: { instance: string }) =>
			runInstanceCommand(async () => {
				const matched = await loadPeerForEndpointMutation(options.instance);
				return {
					persistentKanbanInstanceId: matched.persistentKanbanInstanceId,
					displayName: matched.displayName,
					endpointSelectionMode: matched.endpointSelectionMode ?? "auto_failover",
					activeIngressEndpointId: matched.activeIngressEndpointId ?? "default",
					tlsCertificateSha256Fingerprint: matched.tlsCertificateSha256Fingerprint ?? null,
					ingressEndpoints: matched.ingressEndpoints ?? [
						{
							id: "default",
							label: "默认入口",
							baseUrl: matched.ingressBaseUrl,
							kind: inferPeerKanbanInstanceIngressEndpointKind(matched.ingressBaseUrl),
						},
					],
				};
			}),
		);
	endpoints
		.command("add")
		.description("为已配对实例添加一个候选端点（免重配对，复用既有 grant 与固定 TLS 指纹）。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.requiredOption("--url <url>", "候选端点地址。")
		.option("--id <id>", "端点 ID（省略时自动生成）。")
		.option("--label <label>", "端点显示名。")
		.option("--kind <kind>", `端点类型：${PEER_KANBAN_INSTANCE_INGRESS_ENDPOINT_KINDS.join("、")}。`)
		.option("--priority <position>", "插入优先级位置（从 1 开始；省略则追加到末尾）。")
		.option("--activate", "添加后立即切换为当前活跃端点。")
		.option("--skip-verify", "跳过握手核验。")
		.action(
			async (options: {
				instance: string;
				url: string;
				id?: string;
				label?: string;
				kind?: string;
				priority?: string;
				activate?: boolean;
				skipVerify?: boolean;
			}) =>
				runInstanceCommand(async () => {
					const matched = await loadPeerForEndpointMutation(options.instance);
					const baseUrl = normalizePeerKanbanInstanceIngressBaseUrl(options.url);
					const kind = options.kind
						? parseEndpointKind(options.kind)
						: inferPeerKanbanInstanceIngressEndpointKind(baseUrl);
					const existing: PeerKanbanInstanceIngressEndpointEntry[] =
						matched.ingressEndpoints && matched.ingressEndpoints.length > 0
							? [...matched.ingressEndpoints]
							: [
									{
										id: matched.activeIngressEndpointId ?? "default",
										label: defaultLabelForPeerKanbanInstanceIngressEndpointKind(
											inferPeerKanbanInstanceIngressEndpointKind(matched.ingressBaseUrl),
										),
										baseUrl: matched.ingressBaseUrl,
										kind: inferPeerKanbanInstanceIngressEndpointKind(matched.ingressBaseUrl),
									},
								];
					const id =
						options.id?.trim() ||
						generateEndpointIdFromUrlAndExisting(baseUrl, kind, new Set(existing.map((entry) => entry.id)));
					const entry: PeerKanbanInstanceIngressEndpointEntry = {
						id,
						label: options.label?.trim() || defaultLabelForPeerKanbanInstanceIngressEndpointKind(kind),
						baseUrl,
						kind,
					};
					if (options.priority !== undefined) {
						const position = Number.parseInt(options.priority, 10);
						if (!Number.isInteger(position) || position < 1) {
							throw new Error("--priority 必须是 >= 1 的整数。");
						}
						existing.splice(Math.min(position - 1, existing.length), 0, entry);
					} else {
						existing.push(entry);
					}
					return await client().peerInstanceAccess.updatePairedPeerEndpoints.mutate({
						instance: matched.persistentKanbanInstanceId,
						ingressEndpoints: existing,
						...(options.activate ? { activeIngressEndpointId: entry.id } : {}),
						...(options.skipVerify ? { skipHandshakeVerification: true } : {}),
					});
				}),
		);
	endpoints
		.command("remove")
		.description("删除已配对实例的一个候选端点（至少保留 1 个端点）。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.requiredOption("--endpoint <id>", "要移除的端点 ID。")
		.option("--skip-verify", "跳过握手核验。")
		.action(async (options: { instance: string; endpoint: string; skipVerify?: boolean }) =>
			runInstanceCommand(async () => {
				const matched = await loadPeerForEndpointMutation(options.instance);
				const current = matched.ingressEndpoints ?? [];
				const remaining = current.filter((entry) => entry.id !== options.endpoint);
				if (remaining.length === current.length) {
					throw new Error(`端点 ID「${options.endpoint}」不存在。`);
				}
				const [firstRemaining] = remaining;
				if (!firstRemaining) {
					throw new Error("至少需要保留 1 个入口端点；要完全移除该对端请使用 kanban instance peer remove。");
				}
				const nextActiveId =
					matched.activeIngressEndpointId === options.endpoint
						? firstRemaining.id
						: (matched.activeIngressEndpointId ?? firstRemaining.id);
				return await client().peerInstanceAccess.updatePairedPeerEndpoints.mutate({
					instance: matched.persistentKanbanInstanceId,
					ingressEndpoints: remaining,
					activeIngressEndpointId: nextActiveId,
					...(options.skipVerify ? { skipHandshakeVerification: true } : {}),
				});
			}),
		);
	endpoints
		.command("use")
		.description("热切换已配对实例的当前活跃端点并立即重连状态流（免重配对）。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.requiredOption("--endpoint <id|url>", "目标端点 ID 或 URL。")
		.option("--skip-verify", "跳过握手核验。")
		.action(async (options: { instance: string; endpoint: string; skipVerify?: boolean }) =>
			runInstanceCommand(async () => {
				const matched = await loadPeerForEndpointMutation(options.instance);
				const current = matched.ingressEndpoints ?? [];
				const rawTarget = options.endpoint.trim();
				let normalizedTargetUrl: string | null = null;
				try {
					normalizedTargetUrl = normalizePeerKanbanInstanceIngressBaseUrl(rawTarget);
				} catch {
					normalizedTargetUrl = null;
				}
				let normalizedTargetId: string | null = null;
				try {
					normalizedTargetId = normalizePeerKanbanInstanceIngressEndpointId(rawTarget);
				} catch {
					normalizedTargetId = null;
				}
				const target =
					current.find(
						(entry) => entry.id === rawTarget || (normalizedTargetId !== null && entry.id === normalizedTargetId),
					) ??
					current.find(
						(entry) =>
							entry.baseUrl === rawTarget ||
							(normalizedTargetUrl !== null && entry.baseUrl === normalizedTargetUrl),
					);
				if (!target) {
					throw new Error(`在「${matched.displayName}」的候选端点中未找到「${options.endpoint}」。`);
				}
				return await client().peerInstanceAccess.updatePairedPeerEndpoints.mutate({
					instance: matched.persistentKanbanInstanceId,
					activeIngressEndpointId: target.id,
					...(options.skipVerify ? { skipHandshakeVerification: true } : {}),
				});
			}),
		);
	endpoints
		.command("set-mode")
		.description("设置单对端的多端点切换模式：manual（锁定指定端点）或 auto_failover（主备自动切换与高优先级回切）。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.requiredOption("--mode <manual|auto_failover>", "切换模式。")
		.option("--verify", "切换模式时同步对当前活跃端点执行一次握手核验。")
		.option("--skip-verify", "跳过握手核验（默认）。")
		.action(async (options: { instance: string; mode: string; verify?: boolean; skipVerify?: boolean }) =>
			runInstanceCommand(async () => {
				if (options.verify && options.skipVerify) {
					throw new Error("--verify 与 --skip-verify 不能同时使用。");
				}
				const mode = parseEndpointSelectionMode(options.mode);
				return await client().peerInstanceAccess.updatePairedPeerEndpoints.mutate({
					instance: options.instance,
					endpointSelectionMode: mode,
					skipHandshakeVerification: !options.verify,
				});
			}),
		);
	endpoints
		.command("probe")
		.description("并行探测指定已配对实例的全部候选端点，报告各端点可达性、延迟与细粒度故障归因。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.action(async (options: { instance: string }) =>
			runInstanceCommand(() =>
				client().peerInstanceAccess.probePairedPeerEndpoints.query({ instance: options.instance }),
			),
		);

	peer
		.command("check")
		.description("向一个已配对实例重新握手，报告可达性、当前档位、版本兼容性和是否接收新任务。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.action(async (options: { instance: string }) =>
			runInstanceCommand(() => client().peerInstanceAccess.checkPairedPeer.query({ instance: options.instance })),
		);
	peer
		.command("remove")
		.description("从本实例移除一个已配对实例（不影响对方保存的 grant；要让令牌失效须在对方撤销）。")
		.requiredOption("--instance <name|id>", "实例显示名或持久实例 ID。")
		.action(async (options: { instance: string }) =>
			runInstanceCommand(() => client().peerInstanceAccess.removePairedPeer.mutate({ instance: options.instance })),
		);
}
