import { useId } from "react";
import { NativeSelect } from "@/components/ui/native-select";
import type {
	PeerTaskClaimPreviewResponse,
	PeerTaskClaimStartRequest,
	PeerTaskClaimStartResponse,
} from "@/runtime/peer-task-claim-query";

// 认领对话框里的「本机目标项目」（单卡与整项目共用）：已登记的项目、本机常用目录里找到但还没登记的同一仓库
//（认领时显式登记）、从来源 origin 克隆再登记。登记与克隆都随「认领」这一下用户手势一起做（界面手势即授权，
// 同「添加项目」对话框）；对话框里把要登记的路径完整列出来，按钮文案也说明会登记或克隆。

export type PeerTaskClaimTargetSelection =
	| { kind: "registered"; workspaceId: string }
	| { kind: "register_local_repository"; repositoryPath: string; previewFingerprint: string }
	| { kind: "clone_repository"; gitUrl: string; targetPath: string };

// 预检按哪个目标算（have 提交、只迁卡片的 base ref）：克隆的目标还不存在，按「没有目标」预检。
// 用它当 effect 依赖：改克隆路径不必重新预检。
export function peerTaskClaimTargetPreviewKey(selection: PeerTaskClaimTargetSelection | null): string {
	if (selection?.kind === "registered") return `registered:${selection.workspaceId}`;
	if (selection?.kind === "register_local_repository") return `local:${selection.repositoryPath}`;
	return "none";
}

export function buildPeerTaskClaimTargetPreviewFields(selection: PeerTaskClaimTargetSelection | null): {
	targetWorkspaceId: string | null;
	targetUnregisteredRepositoryPath?: string;
} {
	if (selection?.kind === "registered") return { targetWorkspaceId: selection.workspaceId };
	if (selection?.kind === "register_local_repository")
		return { targetWorkspaceId: null, targetUnregisteredRepositoryPath: selection.repositoryPath };
	return { targetWorkspaceId: null };
}

export function buildPeerTaskClaimTargetStartFields(
	selection: PeerTaskClaimTargetSelection,
): Pick<PeerTaskClaimStartRequest, "targetWorkspaceId" | "targetProjectRegistration"> {
	if (selection.kind === "registered") return { targetWorkspaceId: selection.workspaceId };
	if (selection.kind === "register_local_repository")
		return {
			targetProjectRegistration: {
				kind: "register_local_repository",
				repositoryPath: selection.repositoryPath,
				previewFingerprint: selection.previewFingerprint,
			},
		};
	return {
		targetProjectRegistration: {
			kind: "clone_repository",
			gitUrl: selection.gitUrl,
			targetPath: selection.targetPath.trim(),
		},
	};
}

export function isPeerTaskClaimTargetSelectionComplete(selection: PeerTaskClaimTargetSelection | null): boolean {
	if (!selection) return false;
	return selection.kind !== "clone_repository" || selection.targetPath.trim().length > 0;
}

// 预检回来后自动预选：已登记的唯一 origin 匹配 > 本机找到的唯一 origin 匹配（随认领登记）>
// 什么都没找到时从 origin 克隆（路径预填默认位置）。只按目录名对上的从不自动选。
export function resolveAutomaticPeerTaskClaimTargetSelection(
	preview: Pick<
		PeerTaskClaimPreviewResponse,
		| "selectedTargetWorkspaceId"
		| "selectedUnregisteredLocalRepositoryPath"
		| "unregisteredLocalRepositoryCandidates"
		| "targetProjectCandidates"
		| "cloneSuggestion"
	>,
): PeerTaskClaimTargetSelection | null {
	if (preview.selectedTargetWorkspaceId) return { kind: "registered", workspaceId: preview.selectedTargetWorkspaceId };
	const local = preview.unregisteredLocalRepositoryCandidates.find(
		(candidate) => candidate.repositoryPath === preview.selectedUnregisteredLocalRepositoryPath,
	);
	if (local)
		return {
			kind: "register_local_repository",
			repositoryPath: local.repositoryPath,
			previewFingerprint: local.previewFingerprint,
		};
	if (
		preview.cloneSuggestion &&
		preview.targetProjectCandidates.length === 0 &&
		preview.unregisteredLocalRepositoryCandidates.length === 0
	)
		return {
			kind: "clone_repository",
			gitUrl: preview.cloneSuggestion.gitUrl,
			targetPath: preview.cloneSuggestion.defaultTargetPath ?? "",
		};
	return null;
}

// 重新预检回来后同步当前选择：随认领登记的本机仓库，发起时要带最新一份预检里的指纹（登记状态在选中之后变了，
// 服务端按指纹拒绝，而改不了目标就不会再预检）。新预检里已没有这条候选（例如它已被登记）时清空选择：
// 下拉框里没有这一项，留着它发起时就带着用户看不见的旧选择。
export function refreshPeerTaskClaimTargetSelectionFromPreview(
	selection: PeerTaskClaimTargetSelection | null,
	preview: Pick<PeerTaskClaimPreviewResponse, "unregisteredLocalRepositoryCandidates">,
): PeerTaskClaimTargetSelection | null {
	if (selection?.kind !== "register_local_repository") return selection;
	const candidate = preview.unregisteredLocalRepositoryCandidates.find(
		(entry) => entry.repositoryPath === selection.repositoryPath,
	);
	if (!candidate) return null;
	return candidate.previewFingerprint === selection.previewFingerprint
		? selection
		: { ...selection, previewFingerprint: candidate.previewFingerprint };
}

// 发起后没有受理的卡：总括一句连同来源（或本机）报的逐项阻塞一起说明，只给总括时用户不知道该处理什么。
export function describePeerTaskClaimNotStartedEntry(entry: PeerTaskClaimStartResponse["notStarted"][number]): string {
	const details = entry.blockers.map((blocker) => blocker.message).filter((message) => message.length > 0);
	if (!details.length) return entry.message;
	return `${entry.message.replace(/[。.]$/u, "")}：${details.join("；")}`;
}

// 确认按钮的文案：让用户在点下去之前看得出这一下会登记或克隆项目。
export function describePeerTaskClaimStartAction(
	selection: PeerTaskClaimTargetSelection | null,
	claimLabel: string,
): string {
	if (selection?.kind === "register_local_repository") return `登记项目并${claimLabel}`;
	if (selection?.kind === "clone_repository") return `克隆、登记项目并${claimLabel}`;
	return claimLabel;
}

const LOCAL_OPTION_PREFIX = "local:";
const REGISTERED_OPTION_PREFIX = "registered:";
const CLONE_OPTION_VALUE = "clone";

function selectionToOptionValue(selection: PeerTaskClaimTargetSelection | null): string {
	if (selection?.kind === "registered") return `${REGISTERED_OPTION_PREFIX}${selection.workspaceId}`;
	if (selection?.kind === "register_local_repository") return `${LOCAL_OPTION_PREFIX}${selection.repositoryPath}`;
	if (selection?.kind === "clone_repository") return CLONE_OPTION_VALUE;
	return "";
}

export function PeerTaskClaimTargetProjectField({
	preview,
	selection,
	onSelectionChange,
	otherLocalProjects,
}: {
	preview: PeerTaskClaimPreviewResponse;
	selection: PeerTaskClaimTargetSelection | null;
	onSelectionChange: (selection: PeerTaskClaimTargetSelection | null) => void;
	// 按仓库匹配不到的本机已登记项目（目录名不同、又没有可比的 origin）：允许显式选，但提示确认是同一个仓库。
	otherLocalProjects: ReadonlyArray<{ id: string; path: string }>;
}): React.ReactElement {
	const selectId = useId();
	const clonePathInputId = useId();
	const repository = preview.source.repository;
	const searchedRoots = preview.localRepositoryDiscovery.searchedRootDirectoryPaths;
	const hasAnyOption =
		preview.targetProjectCandidates.length > 0 ||
		preview.unregisteredLocalRepositoryCandidates.length > 0 ||
		otherLocalProjects.length > 0 ||
		preview.cloneSuggestion !== null;

	const onChange = (value: string) => {
		if (!value) return onSelectionChange(null);
		if (value.startsWith(REGISTERED_OPTION_PREFIX))
			return onSelectionChange({ kind: "registered", workspaceId: value.slice(REGISTERED_OPTION_PREFIX.length) });
		if (value.startsWith(LOCAL_OPTION_PREFIX)) {
			const repositoryPath = value.slice(LOCAL_OPTION_PREFIX.length);
			const candidate = preview.unregisteredLocalRepositoryCandidates.find(
				(entry) => entry.repositoryPath === repositoryPath,
			);
			return onSelectionChange(
				candidate
					? {
							kind: "register_local_repository",
							repositoryPath,
							previewFingerprint: candidate.previewFingerprint,
						}
					: null,
			);
		}
		if (value === CLONE_OPTION_VALUE && preview.cloneSuggestion)
			return onSelectionChange({
				kind: "clone_repository",
				gitUrl: preview.cloneSuggestion.gitUrl,
				targetPath: preview.cloneSuggestion.defaultTargetPath ?? "",
			});
	};

	return (
		<div className="space-y-1">
			<label htmlFor={selectId} className="block text-text-primary">
				本机目标项目
			</label>
			{hasAnyOption ? (
				<NativeSelect
					id={selectId}
					fill
					value={selectionToOptionValue(selection)}
					onChange={(event) => onChange(event.target.value)}
				>
					<option value="">选择本机目标项目…</option>
					{preview.targetProjectCandidates.length ? (
						<optgroup label="已登记的项目">
							{preview.targetProjectCandidates.map((candidate) => (
								<option
									key={candidate.workspaceId}
									value={`${REGISTERED_OPTION_PREFIX}${candidate.workspaceId}`}
								>
									{candidate.workspacePath}
									{candidate.matchedBy === "origin_url" ? "（origin 相同）" : "（目录名相同）"}
								</option>
							))}
						</optgroup>
					) : null}
					{preview.unregisteredLocalRepositoryCandidates.length ? (
						<optgroup label="在本机找到、尚未登记（认领时登记为项目）">
							{preview.unregisteredLocalRepositoryCandidates.map((candidate) => (
								<option
									key={candidate.repositoryPath}
									value={`${LOCAL_OPTION_PREFIX}${candidate.repositoryPath}`}
								>
									{candidate.repositoryPath}
									{candidate.matchedBy === "origin_url"
										? "（origin 相同）"
										: "（目录名相同，origin 不同或缺失）"}
								</option>
							))}
						</optgroup>
					) : null}
					{preview.cloneSuggestion ? <option value={CLONE_OPTION_VALUE}>从 origin 克隆到本机并登记</option> : null}
					{otherLocalProjects.length ? (
						<optgroup label="其他已登记项目（与来源仓库不匹配，确认是同一个仓库再选）">
							{otherLocalProjects.map((project) => (
								<option key={project.id} value={`${REGISTERED_OPTION_PREFIX}${project.id}`}>
									{project.path}
								</option>
							))}
						</optgroup>
					) : null}
				</NativeSelect>
			) : null}
			{selection?.kind === "register_local_repository" ? (
				<p className="text-[12px] text-text-secondary">
					认领时会把 <span className="font-mono">{selection.repositoryPath}</span> 登记为本机项目。
				</p>
			) : null}
			{selection?.kind === "clone_repository" ? (
				<div className="space-y-1">
					<label htmlFor={clonePathInputId} className="block text-[12px] text-text-secondary">
						从 <span className="font-mono">{selection.gitUrl}</span> 克隆到（用本机自己的 Git
						凭据），克隆完登记为本机项目：
					</label>
					<input
						id={clonePathInputId}
						type="text"
						value={selection.targetPath}
						placeholder="克隆到的完整路径"
						onChange={(event) => onSelectionChange({ ...selection, targetPath: event.target.value })}
						className="h-8 w-full rounded-md border border-border bg-surface-2 px-2.5 font-mono text-[13px] text-text-primary placeholder:text-text-tertiary focus:border-accent focus:outline-none"
					/>
					{preview.cloneSuggestion && !preview.cloneSuggestion.defaultTargetPath ? (
						<p className="text-[12px] text-status-orange">默认位置已被占用或推不出来，请填一个还不存在的路径。</p>
					) : null}
				</div>
			) : null}
			{!hasAnyOption ? (
				<p className="text-[12px] text-status-orange">
					本机已登记的项目{searchedRoots.length ? `和 ${searchedRoots.join("、")} 下` : ""}都没有找到这个仓库（
					{repository.repositoryDirectoryName}），来源也没有 origin
					可以克隆。先把仓库放到本机并添加为项目，再回来认领。
				</p>
			) : null}
			{preview.localRepositoryDiscovery.truncated ? (
				<p className="text-[12px] text-text-secondary">
					本机项目目录太多，没有搜完；找不到的话可以先手动添加项目再认领。
				</p>
			) : null}
		</div>
	);
}
