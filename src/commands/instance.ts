// `kanban instance …`：跨实例统一看板的实例级管理——本实例的持久身份与设置、签发给来访实例的 grant、
// 本实例已配对的所属实例。这些动作只经本机 runtime 的主端口执行，对端入口上一律不可用。
//
// 典型配对流程（A 要访问 B）：
//   在 B 上：kanban instance settings --ingress-host <B 的可达地址> --ingress-port <端口>（立即生效）；
//           kanban instance grant issue --accessor-name A --permission read   → 输出一次性配对码
//   在 A 上：kanban instance peer add --url http://<B>:<端口> --pairing-code <配对码>
// 撤权在 B 上执行 grant revoke，下一次请求即生效；B 的 runtime 停着时也能撤、能降档、能关入口。
// B 上 access-log 列出 A 做过的写操作与终端连接（标记一律记下，与 agent 能否看到来源无关）。

import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import {
	PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVEL_SUMMARIES,
	PEER_KANBAN_INSTANCE_ACCESS_PERMISSION_LEVELS,
	type PeerKanbanInstanceAccessPermissionLevel,
	peerKanbanInstanceAccessPermissionLevelSchema,
} from "../core/peer-kanban-instance-access-contract";
import {
	revokeIssuedPeerKanbanInstanceAccessGrant,
	setIssuedPeerKanbanInstanceAccessGrantPermissionLevel,
} from "../peer-kanban-instance-access/issued-peer-kanban-instance-access-grant-store";
import { readRecentPeerKanbanInstanceIngressAccessLogEntries } from "../peer-kanban-instance-access/peer-kanban-instance-ingress-access-log";
import { updatePeerKanbanInstanceAccessLocalSettings } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { isRuntimeConnectionRefusedTransportError } from "./cli-runtime-request-retry-while-kanban-runtime-restarts";
import { createRuntimeTrpcClient } from "./task";

async function runInstanceCommand(run: () => Promise<unknown>) {
	try {
		const result = await run();
		process.stdout.write(`${JSON.stringify({ ok: true, ...(result as object) }, null, 2)}\n`);
	} catch (error) {
		process.stdout.write(
			`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`,
		);
		process.exitCode = 1;
	}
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

const client = () => createRuntimeTrpcClient(null, { retryWhileKanbanRuntimeRestarts: false });

export function registerInstanceCommand(program: Command) {
	const instance = program
		.command("instance")
		.description("跨实例统一看板的实例级管理：本实例身份与设置、签发给来访实例的 grant、已配对的所属实例。");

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
		.option("--accepts-new-tasks <true|false>", "是否允许来访实例在本实例上新建任务（与访问权限相互独立）。")
		.option(
			"--releases-tasks <true|false>",
			"是否允许来访实例把本实例上的任务认领走（连同工作树、会话与执行权迁到对方；与访问权限相互独立，默认关）。",
		)
		.option("--ingress-host <host>", "对端入口监听地址，例如本机的 tailnet IP；须与 --ingress-port 同时给出。")
		.option("--ingress-port <port>", "对端入口监听端口。")
		.option("--disable-ingress", "关闭对端入口。")
		.action(
			async (options: {
				acceptsNewTasks?: string;
				releasesTasks?: string;
				ingressHost?: string;
				ingressPort?: string;
				disableIngress?: boolean;
			}) =>
				runInstanceCommand(async () => {
					if (options.disableIngress && (options.ingressHost || options.ingressPort)) {
						throw new Error("--disable-ingress 不能与 --ingress-host / --ingress-port 同时使用。");
					}
					if (Boolean(options.ingressHost) !== Boolean(options.ingressPort)) {
						throw new Error("--ingress-host 与 --ingress-port 必须同时给出。");
					}
					const ingressPort = options.ingressPort ? Number.parseInt(options.ingressPort, 10) : null;
					if (ingressPort !== null && !(ingressPort >= 1 && ingressPort <= 65535)) {
						throw new Error("--ingress-port 必须是 1-65535 的整数。");
					}
					const patch = {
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
						...(options.disableIngress
							? { ingressListener: null }
							: options.ingressHost && ingressPort !== null
								? { ingressListener: { host: options.ingressHost, port: ingressPort } }
								: {}),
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

	const grant = instance.command("grant").description("本实例作为所属实例，签发给来访实例的访问授权。");
	grant
		.command("issue")
		.description("签发一个 grant，输出一次性配对码（含令牌明文，只显示这一次）。")
		.requiredOption("--accessor-name <name>", "来访实例的名称，便于日后辨认和撤销。")
		.requiredOption("--permission <level>", `逐级包含：${PERMISSION_OPTION_HELP}。`)
		.action(async (options: { accessorName: string; permission: string }) =>
			runInstanceCommand(() =>
				client().peerInstanceAccess.issueGrant.mutate({
					accessorDisplayName: options.accessorName,
					permissionLevel: parsePermissionLevel(options.permission),
				}),
			),
		);
	grant
		.command("list")
		.description("列出本实例签发过的 grant（不含令牌）。")
		.action(async () =>
			runInstanceCommand(async () => {
				const { grants } = await client().peerInstanceAccess.listGrants.query();
				return {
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
		.description("调整一个 grant 的权限档位，下一次请求即生效。")
		.requiredOption("--grant-id <id>", "grant 身份。")
		.requiredOption("--permission <level>", `逐级包含：${PERMISSION_OPTION_HELP}。`)
		.action(async (options: { grantId: string; permission: string }) =>
			runInstanceCommand(async () => {
				const permissionLevel = parsePermissionLevel(options.permission);
				try {
					return await client().peerInstanceAccess.setGrantPermissionLevel.mutate({
						grantId: options.grantId,
						permissionLevel,
					});
				} catch (error) {
					// 与 revoke 相同：降档不能等 runtime 起来才能做。
					if (!isRuntimeConnectionRefusedTransportError(error)) throw error;
					return {
						grant: await setIssuedPeerKanbanInstanceAccessGrantPermissionLevel(options.grantId, permissionLevel),
						changedWhileKanbanRuntimeWasNotRunning: true,
					};
				}
			}),
		);
	grant
		.command("revoke")
		.description("撤销一个 grant，下一次请求即生效且不可恢复；本机 runtime 未运行时直接改写授权文件。")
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
		.requiredOption("--url <url>", "所属实例对端入口的地址，例如 http://100.x.y.z:3611。")
		.option("--pairing-code <code>", "配对码。")
		.option("--pairing-code-file <path>", "从文件读取配对码，避免它出现在 shell 历史里。")
		.action(async (options: { url: string; pairingCode?: string; pairingCodeFile?: string }) =>
			runInstanceCommand(async () => {
				if (Boolean(options.pairingCode) === Boolean(options.pairingCodeFile)) {
					throw new Error("--pairing-code 与 --pairing-code-file 必须且只能给出一个。");
				}
				const pairingCode = options.pairingCodeFile
					? (await readFile(options.pairingCodeFile, "utf8")).trim()
					: (options.pairingCode ?? "");
				return await client().peerInstanceAccess.pairWithOwningInstance.mutate({
					ingressBaseUrl: options.url,
					pairingCode,
				});
			}),
		);
	peer
		.command("list")
		.description("列出已配对的所属实例（不含令牌）。")
		.action(async () => runInstanceCommand(() => client().peerInstanceAccess.listPairedPeers.query()));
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
