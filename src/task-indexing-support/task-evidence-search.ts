import pLimit from "p-limit";
import type { RuntimeProjectSummary } from "../core/api-contract";
import { deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl } from "../core/git-remote-repository-identity";
import { parsePeerKanbanInstanceQualifiedWorkspaceId } from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	type EvidenceQuery,
	type EvidenceResult,
	matchesTaskFilter,
	type TaskEvidenceSearch,
	type WorkspaceEvidence,
	workspaceEvidenceSchema,
} from "../core/task-evidence-search-contract";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { readPeerKanbanInstanceProjectCatalog } from "../peer-kanban-instance-access/peer-kanban-instance-project-catalog";
import { hitRelevance } from "./task-evidence-index";
import { createDecisionReader } from "./workspace-decision-evidence";
import type { EvidenceSearchContext } from "./workspace-evidence-search";

type Project = Pick<RuntimeProjectSummary, "id" | "name" | "gitRemoteOriginUrl">;
type Search = (
	workspaceId: string,
	query: EvidenceQuery,
	deadline?: number,
	signal?: AbortSignal,
	context?: EvidenceSearchContext,
) => Promise<WorkspaceEvidence>;
interface Member {
	project: Project;
	device: string;
	instance: string;
	search: Search | null;
	reason?: string;
}
class InvalidPeerEvidence extends Error {}

export function selectEvidenceMembers<T extends Pick<Member, "project" | "instance">>(
	members: T[],
	workspaceId?: string,
) {
	if (!workspaceId) return members;
	const anchor = members.find((m) => m.project.id === workspaceId);
	if (!anchor) throw new Error("找不到指定项目，未扩大搜索范围");
	const identity = deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(anchor.project.gitRemoteOriginUrl);
	if (!identity) return [anchor];
	const same = members.filter(
		(m) => deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(m.project.gitRemoteOriginUrl) === identity,
	);
	const unique = (member: T) => same.filter((m) => m.instance === member.instance).length === 1;
	return unique(anchor) ? same.filter(unique) : [anchor];
}

export async function searchTaskEvidence(
	input: TaskEvidenceSearch,
	local: Project[],
	search: Search,
	signal?: AbortSignal,
): Promise<EvidenceResult> {
	signal?.throwIfAborted();
	const deadline = Date.now() + 90_000;
	const gaps: string[] = [];
	const members: Member[] = local.map((project) => ({ project, device: "本机", instance: "local", search }));
	const query: EvidenceQuery = {
		query: input.query,
		includeToolOutput: input.includeToolOutput,
		limit: input.limit,
		...(input.taskFilter ? { taskFilter: input.taskFilter } : {}),
	};
	const context = {
		readDecisions: createDecisionReader(),
		retain: Boolean(input.workspaceId && !input.taskFilter && !input.includeToolOutput),
	};
	// 已登记的本机锚点必在最终范围内。与设备探测同时启动，仍在下方占用一个并发槽。
	const anchor = members.find((m) => m.project.id === input.workspaceId);
	const localResult = anchor
		? Promise.resolve()
				.then(() => search(anchor.project.id, query, deadline, signal, context))
				.catch(() => null)
		: null;
	const peers = await listPairedPeerKanbanInstanceRecordsWithAccessToken().catch(() => {
		gaps.push("配对设备目录不可读");
		return [];
	});
	await Promise.all(
		peers.map(async (peer) => {
			const catalog = await readPeerKanbanInstanceProjectCatalog(peer, { requestTimeoutMs: 4000, signal }).catch(
				() => null,
			);
			signal?.throwIfAborted();
			const current = catalog?.reachability.status === "reachable" && !catalog.projectsAreFromLastSuccessfulRead;
			if (!current)
				gaps.push(
					`${peer.displayName} · ${catalog?.reachability.status === "access_denied" ? "access_denied" : catalog?.projectsAreFromLastSuccessfulRead ? "离线，仅有旧目录" : (catalog?.reachability.status ?? "目录不可读")}`,
				);
			if (!catalog || catalog.reachability.status === "access_denied") return;
			const access = catalog.owningInstanceAdvertisedAccess;
			const supported = current && access?.peerProtocolVersionCompatible && access.supportsTaskEvidenceSearch;
			const canFilter = !query.taskFilter || access?.supportsTaskEvidenceFilter === true;
			for (const project of catalog.projects) {
				const qualified = parsePeerKanbanInstanceQualifiedWorkspaceId(project.id);
				if (!qualified || qualified.persistentKanbanInstanceId !== peer.persistentKanbanInstanceId) continue;
				members.push({
					project,
					device: catalog.peer.displayName,
					instance: qualified.persistentKanbanInstanceId,
					reason: !current
						? "设备离线，不使用旧命中"
						: supported && !canFilter
							? "对端不支持卡号筛选，未发送查询"
							: "对端未声明会话检索能力或协议不兼容",
					search:
						supported && canFilter
							? async (_, query) => {
									const client = createPeerKanbanInstanceIngressTrpcClient(
										buildOutboundEndpointFromPairedPeerRecord(peer),
										{
											workspaceId: qualified.workspaceId,
											requestTimeoutMs: Math.max(1, Math.min(deadline - Date.now(), 55000)),
										},
									);
									const raw = await client.runtime.searchWorkspaceEvidence.mutate(query, { signal });
									signal?.throwIfAborted();
									const response = workspaceEvidenceSchema.safeParse(raw);
									if (!response.success) throw new InvalidPeerEvidence("对端检索结果格式不兼容");
									if (response.data.hits.some((h) => !matchesTaskFilter(h.taskId, query.taskFilter)))
										throw new InvalidPeerEvidence("对端检索结果与卡号筛选不符");
									return response.data;
								}
							: null,
				});
			}
		}),
	);
	signal?.throwIfAborted();
	// 每个明确选中的项目分别做同源扩展，找不到的只记缺口，不能将空选择退化为全库。
	const selected = new Set<Member>(input.allProjects ? members : []);
	const selectedOrigins = new Set<string>();
	const ids = input.workspaceIds ?? (input.workspaceId ? [input.workspaceId] : []);
	for (const id of new Set(ids)) {
		const anchor = members.find((m) => m.project.id === id);
		if (!anchor) {
			gaps.push(`找不到指定项目 ${id}，未扩大范围`);
			continue;
		}
		const targets = selectEvidenceMembers(members, id);
		for (const target of targets) selected.add(target);
		const origin = deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(anchor.project.gitRemoteOriginUrl);
		if (!origin) gaps.push(`${anchor.device} · ${anchor.project.id} 缺少可核验的网络仓库来源，仅搜索指定工作区`);
		else selectedOrigins.add(origin);
	}
	for (const member of members) {
		if (selected.has(member)) continue;
		const origin = deriveCrossDeviceRepositoryIdentityKeyFromGitRemoteUrl(member.project.gitRemoteOriginUrl);
		if (origin && selectedOrigins.has(origin))
			gaps.push(`${member.device} · ${member.project.id} 所在设备有多个同源副本，未自动合并`);
	}
	const targets = [...selected];
	if (!targets.length) gaps.push("没有可检索的项目，请检查项目登记与设备连接");
	const limit = pLimit(4);
	const results = await Promise.all(
		targets.map((member) =>
			limit(async () => {
				signal?.throwIfAborted();
				const workspaceId = member.project.id;
				let reason = member.reason;
				let result: WorkspaceEvidence | undefined;
				if (member === anchor && localResult) {
					result = (await localResult) ?? undefined;
					if (!result) reason = "本地项目读取失败";
				} else if (Date.now() >= deadline) reason = "查询超时，未覆盖此项目";
				else if (member.search) {
					try {
						result = await member.search(workspaceId, query, deadline, signal, context);
					} catch (error) {
						signal?.throwIfAborted();
						reason =
							member.instance === "local"
								? "本地项目读取失败"
								: error instanceof InvalidPeerEvidence
									? error.message
									: classifyPeerKanbanInstanceIngressRequestFailure(error).reasonCode;
					}
				}
				signal?.throwIfAborted();
				const { hits, ...coverage } = result ?? {
					hits: [],
					cards: 0,
					sessions: 0,
					indexed: 0,
					gaps: [reason ?? "不可用"],
				};
				return {
					coverage: {
						...coverage,
						workspaceId,
						project: member.project.name,
						device: member.device,
						searched: Boolean(result),
					},
					hits: hits.map((hit, rank) => ({
						...hit,
						workspaceId,
						score: hitRelevance(input.query, hit) / (60 + rank + 1),
					})),
				};
			}),
		),
	);
	signal?.throwIfAborted();
	const coverage = results.map((r) => r.coverage);
	const incomplete =
		gaps.length > 0 || coverage.some((c) => !c.searched || c.indexed < c.sessions || c.gaps.length > 0);
	const hits = results
		.flatMap((r) => r.hits)
		.sort((a, b) => Number(b.exact) - Number(a.exact) || b.score - a.score || b.timestamp - a.timestamp);
	return {
		scope: input.allProjects ? "all_projects" : input.workspaceIds ? "selected_projects" : "same_repository",
		includeToolOutput: query.includeToolOutput,
		...(query.taskFilter ? { taskFilter: query.taskFilter } : {}),
		gaps: [...new Set(gaps)],
		coverage,
		coverageStatus: !coverage.some((c) => c.searched) ? "unavailable" : incomplete ? "partial" : "complete",
		hits: hits.slice(0, input.limit),
	};
}
