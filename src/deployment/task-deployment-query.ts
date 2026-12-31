import pLimit from "p-limit";
import {
	type DeploymentEvidenceRequest,
	type DeploymentEvidenceResult,
	deploymentEvidenceResult,
	type RuntimeProjectSummary,
	type TaskDeploymentRequest,
	type TaskDeploymentResult,
} from "../core/api-contract";
import {
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../core/peer-kanban-instance-qualified-workspace-id";
import {
	buildOutboundEndpointFromPairedPeerRecord,
	listPairedPeerKanbanInstanceRecordsWithAccessToken,
	resolveEffectiveEndpointOfPairedPeerRecord,
} from "../peer-kanban-instance-access/paired-peer-kanban-instance-store";
import { getPeerKanbanInstanceConfigurationGeneration } from "../peer-kanban-instance-access/peer-kanban-instance-active-endpoint-registry";
import {
	classifyPeerKanbanInstanceIngressRequestFailure,
	createPeerKanbanInstanceIngressTrpcClient,
} from "../peer-kanban-instance-access/peer-kanban-instance-ingress-outbound-client";
import { readPeerKanbanInstanceProjectCatalog } from "../peer-kanban-instance-access/peer-kanban-instance-project-catalog";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { deploymentRepositoryKey, readDeploymentEvidence } from "./task-deployment-evidence";

type Task = TaskDeploymentRequest["tasks"][number];
type Project = Pick<RuntimeProjectSummary, "id" | "gitRemoteOriginUrl">;
type Device = {
	projects: () => Promise<Project[]>;
	read: (input: DeploymentEvidenceRequest) => Promise<DeploymentEvidenceResult>;
	current: () => boolean;
};
type Target = { targetInstance: string; targetInstanceId: string | null };
class Unavailable extends Error {}
function unknown(tasks: Task[], target: Target, reason: string): TaskDeploymentResult[] {
	return tasks.map((task) => ({
		...task,
		deployment: { ...target, status: "unknown", knownCommits: null, matchedCommits: null, unavailableReason: reason },
	}));
}

export async function compareDeploymentGroup(
	tasks: Task[],
	source: Device,
	destination: Device,
	target: Target,
	detail: boolean,
): Promise<TaskDeploymentResult[]> {
	const id = tasks[0].workspaceId;
	const workspaceId = parsePeerKanbanInstanceQualifiedWorkspaceId(id)?.workspaceId ?? id;
	let targetWorkspaceId = workspaceId;
	let repository: string | null = null;
	if (source !== destination) {
		const [from, to] = await Promise.all([source.projects(), destination.projects()]);
		repository = deploymentRepositoryKey(from.find((p) => p.id === workspaceId)?.gitRemoteOriginUrl);
		if (!repository) return unknown(tasks, target, "source_repository_unknown");
		const matches = to.filter((p) => deploymentRepositoryKey(p.gitRemoteOriginUrl) === repository);
		if (matches.length !== 1)
			return unknown(tasks, target, matches.length ? "target_project_ambiguous" : "target_project_not_found");
		targetWorkspaceId = matches[0].id;
	}
	const read = async (device: Device, input: DeploymentEvidenceRequest) => {
		const result = deploymentEvidenceResult.parse(await device.read(input));
		if (result.workspaceId !== input.workspaceId || result.repository !== repository || !device.current())
			throw new Unavailable("device_identity_changed");
		return result;
	};
	const versionOfTarget = async () =>
		(await read(destination, { workspaceId: targetWorkspaceId, repository })).version;
	for (let attempt = 0; attempt < 2; attempt++) {
		const same = source === destination;
		const version = same ? null : await versionOfTarget();
		const result = await read(source, {
			workspaceId,
			repository,
			compare: { version, detail, tasks: tasks.map(({ taskId, createdAt }) => ({ taskId, createdAt })) },
		});
		const compared = same ? result.version : version;
		const current = same ? compared : await versionOfTarget();
		if (!source.current() || !destination.current()) return unknown(tasks, target, "device_identity_changed");
		if (
			JSON.stringify(current) !== JSON.stringify(compared) ||
			JSON.stringify(result.version) !== JSON.stringify(compared) ||
			(!attempt && result.matches.some((m) => m.reason === "task_changed" || m.reason === "deployment_changed"))
		)
			continue;
		return tasks.map((task) => {
			const found = result.matches.filter((m) => m.taskId === task.taskId && m.createdAt === task.createdAt);
			const m = found[0];
			if (
				found.length !== 1 ||
				!m ||
				(m.matched !== null &&
					(m.known === null ||
						m.matched > m.known ||
						(detail && m.unmatched?.length !== m.known - m.matched) ||
						(!compared && m.known > 0)))
			)
				return unknown([task], target, "invalid_response")[0];
			const status =
				m.reason || m.known === null || m.matched === null
					? "unknown"
					: m.known === 0
						? "no_commits"
						: m.matched === m.known
							? "all"
							: m.matched === 0
								? "none"
								: "partial";
			return {
				...task,
				deployment: {
					...target,
					targetWorkspaceId,
					status,
					knownCommits: m.known,
					matchedCommits: m.matched,
					...(compared
						? {
								deployedSourceCommit: compared.deployedSourceCommit,
								deployedAt: compared.deployedAt,
								...(detail ? { deploymentId: compared.deploymentId } : {}),
							}
						: {}),
					...(detail && m.unmatched ? { unmatchedCommits: m.unmatched } : {}),
					...(status === "unknown" ? { unavailableReason: m.reason ?? "invalid_response" } : {}),
				},
			};
		});
	}
	return unknown(tasks, target, "deployment_changed");
}

// 本机组合两端。对端只接受裸项目 ID，不能替来访者继续转发。
export async function queryTaskDeployment(
	request: TaskDeploymentRequest,
	localProjects: () => Promise<Project[]>,
	signal?: AbortSignal,
): Promise<TaskDeploymentResult[]> {
	const { tasks, targetInstance: name } = request;
	const identity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
	const localId = identity?.persistentKanbanInstanceId;
	const peers =
		name || tasks.some((t) => looksLikePeerKanbanInstanceQualifiedWorkspaceId(t.workspaceId))
			? await listPairedPeerKanbanInstanceRecordsWithAccessToken()
			: [];
	const devices = new Map<string, Promise<Device>>();
	let directory: Promise<Project[]> | undefined;
	const local: Device = {
		projects: () => {
			directory ??= localProjects();
			return directory;
		},
		read: (input) => readDeploymentEvidence(input, signal),
		current: () => !signal?.aborted,
	};
	async function connect(id: string): Promise<Device> {
		const peer = peers.find((p) => p.persistentKanbanInstanceId === id);
		if (!peer) throw new Unavailable("unpaired_device");
		const gen = getPeerKanbanInstanceConfigurationGeneration(id);
		const current = () => !signal?.aborted && getPeerKanbanInstanceConfigurationGeneration(id) === gen;
		const endpoint = resolveEffectiveEndpointOfPairedPeerRecord(peer);
		const catalog = await readPeerKanbanInstanceProjectCatalog(peer, {
			requestTimeoutMs: 4000,
			signal,
			shouldPersistSnapshot: () => false,
			shouldObserveAccessTokenRejection: current,
			explicitEndpoint: endpoint,
		});
		if (catalog.reachability.status !== "reachable" || catalog.projectsAreFromLastSuccessfulRead)
			throw new Unavailable(
				catalog.reachability.status === "access_denied" ? "access_denied" : "device_unreachable",
			);
		if (
			!catalog.owningInstanceAdvertisedAccess?.peerProtocolVersionCompatible ||
			!catalog.owningInstanceAdvertisedAccess.supportsTaskDeployment
		)
			throw new Unavailable("unsupported_device");
		const client = createPeerKanbanInstanceIngressTrpcClient(
			{ ...buildOutboundEndpointFromPairedPeerRecord(peer, endpoint), shouldObserveAccessTokenRejection: current },
			{
				requestTimeoutMs: 12000,
			},
		);

		return {
			current,
			projects: async () =>
				catalog.projects.flatMap((p) => {
					const ref = parsePeerKanbanInstanceQualifiedWorkspaceId(p.id);
					return ref?.persistentKanbanInstanceId === id
						? [{ id: ref.workspaceId, gitRemoteOriginUrl: p.gitRemoteOriginUrl }]
						: [];
				}),
			read: async (input) => {
				if (!current()) throw new Unavailable("device_identity_changed");
				try {
					return await client.support.deploymentEvidence.mutate(input, { signal });
				} catch (error) {
					const { kind } = classifyPeerKanbanInstanceIngressRequestFailure(error);
					throw new Unavailable(kind === "unreachable" ? "device_unreachable" : kind);
				}
			},
		};
	}
	function device(id?: string) {
		if (!id || id === localId) return Promise.resolve(local);
		const pending = devices.get(id) ?? connect(id);
		devices.set(id, pending);
		return pending;
	}
	const all = [...(identity ? [identity] : []), ...peers];
	const exact = all.find((p) => p.persistentKanbanInstanceId === name);
	const named = all.filter((p) => p.displayName?.toLowerCase() === name?.toLowerCase());
	const selected = name ? (exact ?? (named.length === 1 ? named[0] : undefined)) : identity;
	if (name && !selected)
		return unknown(
			tasks,
			{ targetInstance: name, targetInstanceId: null },
			named.length ? "ambiguous_device" : "unpaired_device",
		);
	const target = {
		targetInstance: selected?.displayName ?? "本机",
		targetInstanceId: selected?.persistentKanbanInstanceId ?? null,
	};
	const groups = new Map<string, Task[]>();
	for (const task of tasks) {
		const group = groups.get(task.workspaceId) ?? [];
		group.push(task);
		groups.set(task.workspaceId, group);
	}
	const limit = pLimit(4);
	const results = await Promise.all(
		Array.from(groups, ([id, group]) =>
			limit(async () => {
				try {
					signal?.throwIfAborted();
					const ref = parsePeerKanbanInstanceQualifiedWorkspaceId(id);
					if (looksLikePeerKanbanInstanceQualifiedWorkspaceId(id) && !ref) throw new Unavailable("invalid_source");
					const [source, destination] = await Promise.all([
						device(ref?.persistentKanbanInstanceId),
						device(selected?.persistentKanbanInstanceId),
					]);
					return await compareDeploymentGroup(group, source, destination, target, request.detail ?? false);
				} catch (error) {
					return unknown(group, target, error instanceof Unavailable ? error.message : "deployment_query_failed");
				}
			}),
		),
	);
	return results.flat();
}
