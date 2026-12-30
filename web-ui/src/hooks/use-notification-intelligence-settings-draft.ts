import {
	describeAuxiliaryAiProviderProblem,
	describeNotificationIntelligencePurposeBindingProblem,
	findNotificationIntelligencePurposeBindingProblems,
	listAuxiliaryAiBoundProviderIds,
	listNewlyIntroducedNotificationIntelligencePurposeBindingProblems,
	type ProviderConnectionTestModel,
	resolveProviderConnectionTestModel,
} from "@runtime-notification-intelligence-purpose-binding-problems";
import { useEffect, useRef, useState } from "react";
import {
	type AuxiliaryAiLegacyDefaultRoutes,
	type AuxiliaryAiProviderPreset,
	type AuxiliaryAiSettings,
	type AuxiliaryAiSystemPrompts,
	type NotificationIntelligenceSettings,
	type NotificationProviderConnectionTestResult,
	type NotificationProviderProfile,
	notificationIntelligenceClient,
} from "@/runtime/notification-intelligence-query";
import { detectApiKeyProviderMismatch, maskApiKeyTail } from "@/utils/api-key-provider-mismatch";
import {
	allocateModelProviderId,
	describeModelProviderIdProblem,
	slugifyDisplayNameToModelProviderId,
} from "@/utils/model-provider-id";
import { describeSaveRequestError } from "@/utils/trpc-input-validation-error-message";

const emptyProvider: NotificationProviderProfile = {
	modelProviderId: "deepinfra",
	displayName: "DeepInfra",
	providerProtocol: "deepinfra",
	credentialSource: "system_credential_store",
	alibabaRegion: "beijing",
	credentialConfigured: false,
	credentialStatusMessage: null,
	credentialTail: null,
	credentialStored: false,
	credentialUpdatedAt: null,
	credentialEnvironmentVariableName: null,
};
const browserVoiceStorageKey = "kanban-notification-browser-voice-uri";
/** 单个 Provider 档案的就地保存/测试状态机；整窗 Save 不经过它。 */
export type ProviderRunState =
	| { status: "idle" }
	| { status: "confirming_overwrite" }
	| { status: "saving" }
	| { status: "save_failed"; message: string }
	| { status: "saved"; savedAt: string; notice?: string }
	| { status: "testing" }
	| { status: "test_success"; result: NotificationProviderConnectionTestResult }
	| { status: "test_failed"; message: string; result?: NotificationProviderConnectionTestResult }
	| { status: "stale" };
type ProviderDraft = {
	localOnly?: boolean;
	/** 稳定的草稿标识：异步回包按它找回档案，而不是按可能变化的下标或 ID。 */
	draftKey: string;
	profile: NotificationProviderProfile;
	savedProfile?: NotificationProviderProfile;
	apiKey: string;
	deleteSavedCredential: boolean;
	changed: boolean;
	isReplacingKey: boolean;
	runState: ProviderRunState;
	/** 最近一次发起或失效的请求序号；回包序号对不上即为迟到回包，丢弃。 */
	requestSeq: number;
	/** savedProfile 来自哪次请求的回包；较旧的回包不得覆盖较新的已保存状态。 */
	savedProfileSeq: number;
	/** 未保存的自定义档案：ID 随显示名称自动生成；用户在高级设置里手动改过 ID 后不再跟随。 */
	modelProviderIdFollowsDisplayName: boolean;
};
/** 覆写已存 key 前给用户核对的信息：只含脱敏尾号，不含明文。 */
export type ProviderCredentialOverwriteTarget = {
	draftKey: string;
	displayName: string;
	modelProviderId: string;
	baseUrl?: string;
	previousTail: string | null;
	/** previousTail 为 null 的原因：钥匙串锁定/不可读，或切到环境变量来源后钥匙串里仍保留旧 key。 */
	previousTailUnavailableReason: "keychain_unreadable" | "retained_after_source_switch" | null;
	nextTail: string;
	mismatchMessage: string | null;
};
let providerDraftKeyCounter = 0;
let providerRequestSeqCounter = 0;
const nextProviderRequestSeq = () => ++providerRequestSeqCounter;
const providerDraft = (profile: NotificationProviderProfile, saved = true, draftKey?: string): ProviderDraft => ({
	draftKey: draftKey ?? `provider-draft-${++providerDraftKeyCounter}`,
	profile,
	savedProfile: saved ? profile : undefined,
	apiKey: "",
	deleteSavedCredential: false,
	changed: false,
	isReplacingKey: false,
	runState: { status: "idle" },
	requestSeq: 0,
	savedProfileSeq: saved ? nextProviderRequestSeq() : 0,
	modelProviderIdFollowsDisplayName: false,
});
function invalidatedRunState(runState: ProviderRunState): ProviderRunState {
	return runState.status === "test_success" ||
		runState.status === "test_failed" ||
		runState.status === "testing" ||
		runState.status === "stale"
		? { status: "stale" }
		: { status: "idle" };
}
function overwriteTargetFor(draft: ProviderDraft): ProviderCredentialOverwriteTarget | null {
	const apiKey = draft.apiKey.trim();
	const savedProfile = draft.savedProfile;
	if (!apiKey || draft.profile.credentialSource !== "system_credential_store" || !savedProfile) return null;
	const savedInKeychain = savedProfile.credentialSource === "system_credential_store";
	// 钥匙串里只要还留着引用就算「已存」：切到环境变量来源不会删除它，切回写新 key 时会覆写并删除。
	if (!(savedProfile.credentialStored || (savedInKeychain && savedProfile.credentialConfigured))) return null;
	const previousTail = savedInKeychain ? savedProfile.credentialTail : null;
	return {
		draftKey: draft.draftKey,
		displayName: draft.profile.displayName,
		modelProviderId: draft.profile.modelProviderId,
		baseUrl: draft.profile.baseUrl || undefined,
		previousTail,
		previousTailUnavailableReason: previousTail
			? null
			: savedInKeychain
				? "keychain_unreadable"
				: "retained_after_source_switch",
		nextTail: maskApiKeyTail(apiKey),
		mismatchMessage: detectApiKeyProviderMismatch(apiKey.slice(0, 12), draft.profile.baseUrl)?.message ?? null,
	};
}
const providerSaveRequest = (draft: ProviderDraft) => ({
	...(draft.localOnly && { localOnly: true }),
	profile: {
		...draft.profile,
		baseUrl: draft.profile.baseUrl || undefined,
		// 清空或纯空白的默认模型视为未设置，不把空白模型名存下来或发往上游。
		defaultModelId: draft.profile.defaultModelId?.trim() || undefined,
	},
	apiKey: draft.apiKey.trim() || undefined,
	deleteSavedCredential: draft.deleteSavedCredential || undefined,
});
/**
 * 保存后是否自动探活：只有「本次刚输入新钥匙串 key」（用户主动为这个端点提供了 key），或「落盘后的端点、来源都与上次
 * 已可测的保存一致」时才自动测。其余情况（首次可测、来源变更、端点变更）一律跳过，避免把已有凭据自动发往未经确认的端点。
 * 端点比较用回包里实际落盘的 baseUrl（后端可能回填预设默认值）。返回跳过原因文案；可自动测时返回 null。
 */
function describeAutoTestSkipReason(
	requestDraft: ProviderDraft,
	savedProvider: NotificationProviderProfile,
	isConnectionTestableProfile: (profile: NotificationProviderProfile) => boolean,
): string | null {
	if (requestDraft.apiKey.trim() && savedProvider.credentialSource === "system_credential_store") return null;
	const previous = requestDraft.savedProfile;
	const suffix = "未自动测试；确认端点可信后请手动点「测试连接」";
	if (!previous) return `首次保存，${suffix}`;
	if (previous.credentialSource !== savedProvider.credentialSource) return `凭据来源已变更，${suffix}`;
	if ((previous.baseUrl ?? "") !== (savedProvider.baseUrl ?? "")) return `端点已变更，${suffix}`;
	if (!isConnectionTestableProfile(previous)) return `首次保存为可测试的配置，${suffix}`;
	return null;
}
/** 「测试连接」将用的模型；与后端探活共用 resolveProviderConnectionTestModel，预告与实际请求不会分叉。 */
export type ConnectionTestModel = ProviderConnectionTestModel;

function mergeSharedRouteDraft(
	current: AuxiliaryAiSettings | null,
	baseline: AuxiliaryAiSettings | null,
	sharedRoute: AuxiliaryAiSettings["sharedRoute"],
) {
	return current && JSON.stringify(current.sharedRoute) === JSON.stringify(baseline?.sharedRoute)
		? { ...current, sharedRoute }
		: current;
}

export function useNotificationIntelligenceSettingsDraft(open: boolean) {
	const revision = useRef<string | undefined>(undefined);
	const [hasSyncDevice, setHasSyncDevice] = useState(false);
	const [generation, refresh] = useState(0);
	const [settings, setSettings] = useState<NotificationIntelligenceSettings | null>(null);
	const [auxiliaryAi, setAuxiliaryAi] = useState<AuxiliaryAiSettings | null>(null);
	const [savedAuxiliaryAi, setSavedAuxiliaryAi] = useState<AuxiliaryAiSettings | null>(null);
	const [legacyDefaultAiRoutes, setLegacyDefaultAiRoutes] = useState<AuxiliaryAiLegacyDefaultRoutes>({});
	const [providerPresets, setProviderPresets] = useState<AuxiliaryAiProviderPreset[]>([]);
	const [defaultSystemPrompts, setDefaultSystemPrompts] = useState<AuxiliaryAiSystemPrompts | null>(null);
	const [savedSettings, setSavedSettings] = useState<NotificationIntelligenceSettings | null>(null);
	const [providerDrafts, setProviderDrafts] = useState<ProviderDraft[]>([]);
	// 草稿的同步真相：异步保存/测试回来后要立刻读到最新草稿（含序号），不能等下一次渲染。
	const providerDraftsRef = useRef<ProviderDraft[]>([]);
	const commitProviderDrafts = (update: (current: ProviderDraft[]) => ProviderDraft[]) => {
		providerDraftsRef.current = update(providerDraftsRef.current);
		setProviderDrafts(providerDraftsRef.current);
	};
	const patchProviderDraft = (draftKey: string, patch: (draft: ProviderDraft) => ProviderDraft) =>
		commitProviderDrafts((current) => current.map((draft) => (draft.draftKey === draftKey ? patch(draft) : draft)));
	const findProviderDraft = (draftKey: string) =>
		providerDraftsRef.current.find((draft) => draft.draftKey === draftKey);
	const [overwriteConfirmation, setOverwriteConfirmation] = useState<{
		targets: ProviderCredentialOverwriteTarget[];
	} | null>(null);
	const overwriteConfirmationResolverRef = useRef<((confirmed: boolean) => void) | null>(null);
	function requestOverwriteConfirmation(targets: ProviderCredentialOverwriteTarget[]): Promise<boolean> {
		overwriteConfirmationResolverRef.current?.(false);
		return new Promise<boolean>((resolve) => {
			overwriteConfirmationResolverRef.current = resolve;
			setOverwriteConfirmation({ targets });
		});
	}
	function resolveOverwriteConfirmation(confirmed: boolean) {
		const resolve = overwriteConfirmationResolverRef.current;
		overwriteConfirmationResolverRef.current = null;
		setOverwriteConfirmation(null);
		resolve?.(confirmed);
	}
	const [browserVoiceUri, setBrowserVoiceUri] = useState("");
	const [savedBrowserVoiceUri, setSavedBrowserVoiceUri] = useState("");
	const [loadError, setLoadError] = useState("");
	useEffect(() => {
		setSettings(null);
		setSavedSettings(null);
		setAuxiliaryAi(null);
		setSavedAuxiliaryAi(null);
		setLegacyDefaultAiRoutes({});
		setProviderPresets([]);
		setDefaultSystemPrompts(null);
		commitProviderDrafts(() => []);
		setLoadError("");
		overwriteConfirmationResolverRef.current?.(false);
		overwriteConfirmationResolverRef.current = null;
		setOverwriteConfirmation(null);
		if (!open) return;
		let cancelled = false;
		const voice = localStorage.getItem(browserVoiceStorageKey) ?? "";
		setBrowserVoiceUri(voice);
		setSavedBrowserVoiceUri(voice);
		void notificationIntelligenceClient()
			.getSettings.query()
			.then((result) => {
				if (cancelled) return;
				revision.current = result.revision;
				setHasSyncDevice(result.hasSyncDevice ?? false);
				setSettings(result.settings);
				setSavedSettings(result.settings);
				setAuxiliaryAi(result.auxiliaryAi ?? null);
				setSavedAuxiliaryAi(result.auxiliaryAi ?? null);
				setLegacyDefaultAiRoutes(result.legacyDefaultAiRoutes ?? {});
				setProviderPresets(result.providerPresets ?? []);
				setDefaultSystemPrompts(result.defaultSystemPrompts ?? null);
				commitProviderDrafts(() => result.providers.map((profile) => providerDraft(profile)));
			})
			.catch(() => {
				if (!cancelled) setLoadError("无法读取 AI 与语音设置，请关闭设置后重试");
			});
		return () => {
			cancelled = true;
		};
	}, [open, generation]);
	function resolveConnectionTestModel(profile: NotificationProviderProfile): ConnectionTestModel | null {
		return resolveProviderConnectionTestModel({
			requestedModelId: profile.localModelId,
			modelProviderId: profile.modelProviderId,
			defaultModelId: profile.defaultModelId,
			auxiliaryAi: savedAuxiliaryAi,
			legacyRoutes: legacyDefaultAiRoutes,
		});
	}
	const isConnectionTestableProfile = (profile: NotificationProviderProfile) =>
		profile.providerProtocol === "openai_compatible" &&
		Boolean(profile.baseUrl) &&
		resolveConnectionTestModel(profile) !== null &&
		profile.credentialConfigured;
	// 自动 id 要避开其他档案与所有用途引用的 id：旧版绑定、辅助 AI 共享路由与各用途路由（含旧版隐式路由）。
	// 撞上悬空绑定会让新档案悄悄接管原有用途（业务请求发往新端点），或把历史 not_found 问题变成「新引入」而锁死保存。
	// 已保存设置里的引用一律占用；草稿设置里的引用排除当前档案自身的 id（草稿路由可能正指向它，跟随改名时不能与自己冲突）。
	function listOccupiedProviderIds(excludeDraftKey?: string) {
		const excludedDraftId = providerDraftsRef.current.find((draft) => draft.draftKey === excludeDraftKey)?.profile
			.modelProviderId;
		const legacyBindingProviderIds = (candidate: NotificationIntelligenceSettings | null) =>
			candidate
				? [
						candidate.taskNameSuggestionBinding,
						candidate.independentTaskCreationDraftGenerationBinding,
						candidate.notificationAssessmentBinding,
						candidate.notificationSpeechBinding,
					].flatMap((binding) => (binding ? [binding.modelProviderId] : []))
				: [];
		const routedProviderIds = (candidate: AuxiliaryAiSettings | null) =>
			candidate ? [...listAuxiliaryAiBoundProviderIds(candidate, legacyDefaultAiRoutes)] : [];
		const draftReferencedIds = [...legacyBindingProviderIds(settings), ...routedProviderIds(auxiliaryAi)].filter(
			(providerId) => providerId !== excludedDraftId,
		);
		return new Set([
			...providerDraftsRef.current
				.filter((draft) => draft.draftKey !== excludeDraftKey)
				.map((draft) => draft.profile.modelProviderId),
			...legacyBindingProviderIds(savedSettings),
			...routedProviderIds(savedAuxiliaryAi),
			...draftReferencedIds,
		]);
	}
	/** 自定义档案的 ID：显示名称就地转换（不翻译），为空回退 provider-N；冲突加 -2、-3 后缀并为后缀预留长度。 */
	function generateCustomProviderId(displayName: string, occupied: Set<string>, fallbackSuffixStart: number) {
		const slug = slugifyDisplayNameToModelProviderId(displayName);
		if (slug) return allocateModelProviderId(slug, occupied);
		let suffix = fallbackSuffixStart;
		while (occupied.has(`provider-${suffix}`)) suffix++;
		return `provider-${suffix}`;
	}
	function updateProvider(providerIndex: number, value: Partial<ProviderDraft>) {
		// 任何编辑都让在途请求的回包作废，并把已有测试结果降为 stale，防止拿旧配置的绿灯误导。
		commitProviderDrafts((current) =>
			current.map((draft, index) =>
				index === providerIndex
					? {
							...draft,
							...value,
							changed: true,
							requestSeq: nextProviderRequestSeq(),
							runState: invalidatedRunState(draft.runState),
						}
					: draft,
			),
		);
	}
	const hasUnsavedChanges =
		providerDrafts.some((draft) => draft.changed) ||
		JSON.stringify(settings) !== JSON.stringify(savedSettings) ||
		JSON.stringify(auxiliaryAi) !== JSON.stringify(savedAuxiliaryAi) ||
		browserVoiceUri !== savedBrowserVoiceUri;
	function activeBindings(settings: NotificationIntelligenceSettings) {
		return auxiliaryAi
			? { ...settings, notificationAssessmentBinding: null, independentTaskCreationDraftGenerationBinding: null }
			: settings;
	}
	const purposeBindingProblems = settings
		? findNotificationIntelligencePurposeBindingProblems(
				activeBindings(settings),
				providerDrafts.map((draft) => draft.profile),
			)
		: [];
	// 单档案保存前的校验：与整窗 Save 同一套重复 ID 与绑定问题规则，但只看这一个档案对已落盘设置的影响。
	function validateSingleProviderDraft(providerIndex: number) {
		const draft = providerDrafts[providerIndex];
		if (!draft) throw new Error("找不到要保存的 Provider");
		const providerId = draft.profile.modelProviderId;
		const idProblem = describeModelProviderIdProblem(providerId);
		if (idProblem) throw new Error(`Provider ID ${idProblem}`);
		if (
			providerDrafts.some(
				(candidate, index) =>
					index !== providerIndex &&
					(candidate.changed || candidate.savedProfile) &&
					candidate.profile.modelProviderId === providerId,
			)
		)
			throw new Error("Provider ID 重复，请使用不同的 ID");
		const savedProfiles = providerDrafts.flatMap((candidate) =>
			candidate.savedProfile ? [candidate.savedProfile] : [],
		);
		if (savedSettings) {
			const profilesAfterSave = [
				...savedProfiles.filter(
					(profile) =>
						profile.modelProviderId !== providerId &&
						profile.modelProviderId !== draft.savedProfile?.modelProviderId,
				),
				draft.profile,
			];
			const newlyIntroduced = listNewlyIntroducedNotificationIntelligencePurposeBindingProblems(
				findNotificationIntelligencePurposeBindingProblems(activeBindings(savedSettings), savedProfiles),
				findNotificationIntelligencePurposeBindingProblems(activeBindings(savedSettings), profilesAfterSave),
			);
			if (newlyIntroduced.length > 0)
				throw new Error(newlyIntroduced.map(describeNotificationIntelligencePurposeBindingProblem).join("；"));
		}
		const savedActiveAiProviderIds = savedAuxiliaryAi
			? listAuxiliaryAiBoundProviderIds(savedAuxiliaryAi, legacyDefaultAiRoutes)
			: new Set<string>();
		if (draft.savedProfile && savedActiveAiProviderIds.has(providerId)) {
			const problem = describeAuxiliaryAiProviderProblem(providerId, draft.profile);
			if (problem && !describeAuxiliaryAiProviderProblem(providerId, draft.savedProfile))
				throw new Error(`${problem}，请先解除用途绑定`);
		}
	}
	async function testProviderByDraftKey(draftKey: string) {
		const draft = findProviderDraft(draftKey);
		if (!draft) return;
		if (draft.changed || !draft.savedProfile) {
			patchProviderDraft(draftKey, (current) => ({
				...current,
				runState: { status: "test_failed", message: "当前档案有未保存改动，请先点击「保存此 Provider」后再测试" },
			}));
			return;
		}
		if (draft.savedProfile.providerProtocol !== "openai_compatible") {
			patchProviderDraft(draftKey, (current) => ({
				...current,
				runState: { status: "test_failed", message: "语音合成档案不支持文本探活，请用「试听」验证" },
			}));
			return;
		}
		const requestSeq = nextProviderRequestSeq();
		patchProviderDraft(draftKey, (current) => ({ ...current, requestSeq, runState: { status: "testing" } }));
		let runState: ProviderRunState;
		try {
			// 显式带上页面预告的模型，后端按同一规则解析时两者一致；推算不出模型时交给后端给出缺项提示。
			const previewedModel = resolveConnectionTestModel(draft.savedProfile);
			const result = await notificationIntelligenceClient().testProvider.mutate({
				modelProviderId: draft.savedProfile.modelProviderId,
				...(previewedModel ? { modelId: previewedModel.modelId } : {}),
			});
			runState = result.ok
				? { status: "test_success", result }
				: { status: "test_failed", message: result.message, result };
		} catch {
			runState = { status: "test_failed", message: "测试请求未完成，请稍后重试" };
		}
		if (findProviderDraft(draftKey)?.requestSeq !== requestSeq) return;
		patchProviderDraft(draftKey, (current) => ({ ...current, runState }));
	}
	async function testSingleProvider(providerIndex: number) {
		const draft = providerDraftsRef.current[providerIndex];
		if (draft) await testProviderByDraftKey(draft.draftKey);
	}
	async function saveSingleProvider(providerIndex: number) {
		const draft = providerDraftsRef.current[providerIndex];
		if (!draft) return;
		const { draftKey } = draft;
		try {
			validateSingleProviderDraft(providerIndex);
		} catch (error) {
			patchProviderDraft(draftKey, (current) => ({
				...current,
				runState: { status: "save_failed", message: describeSaveRequestError(error) },
			}));
			return;
		}
		const overwriteTarget = overwriteTargetFor(draft);
		if (overwriteTarget) {
			const runStateBeforeConfirmation = draft.runState;
			patchProviderDraft(draftKey, (current) => ({ ...current, runState: { status: "confirming_overwrite" } }));
			const confirmed = await requestOverwriteConfirmation([overwriteTarget]);
			if (!confirmed) {
				// 取消确认回到确认前的状态（例如仍是 stale），而不是一律 idle。
				patchProviderDraft(draftKey, (current) => ({ ...current, runState: runStateBeforeConfirmation }));
				return;
			}
		}
		const requestDraft = findProviderDraft(draftKey);
		if (!requestDraft) return;
		const requestSeq = nextProviderRequestSeq();
		patchProviderDraft(draftKey, (current) => ({ ...current, requestSeq, runState: { status: "saving" } }));
		let savedProvider: NotificationProviderProfile;
		try {
			const result = await notificationIntelligenceClient().saveProvider.mutate({
				...providerSaveRequest(requestDraft),
				...(revision.current && { revision: revision.current }),
			});
			revision.current = result.revision;
			savedProvider = result.provider;
			// 路由变更只随触发补选的回包送达，独立于单档草稿的改名与保存序号。
			if (result.sharedRoute && findProviderDraft(draftKey)) {
				mergeSavedRoute(result.sharedRoute, savedAuxiliaryAi);
			}
		} catch (error) {
			if (findProviderDraft(draftKey)?.requestSeq !== requestSeq) return;
			patchProviderDraft(draftKey, (current) => ({
				...current,
				runState: { status: "save_failed", message: describeSaveRequestError(error) },
			}));
			return;
		}
		if (findProviderDraft(draftKey)?.requestSeq !== requestSeq) {
			// 保存期间又改了这个档案（正常交互已锁定输入，这里是兜底）：只在回包比现有已保存状态新、且仍是同一 ID 时
			// 更新 savedProfile；已落盘的 key 从草稿里清掉，避免下次再拿同一把 key 自我覆写。
			const sentApiKey = requestDraft.apiKey.trim();
			patchProviderDraft(draftKey, (current) => {
				if (
					requestSeq <= current.savedProfileSeq ||
					savedProvider.modelProviderId !==
						(current.savedProfile?.modelProviderId ?? current.profile.modelProviderId)
				)
					return current;
				const keyPersisted = Boolean(sentApiKey) && current.apiKey.trim() === sentApiKey;
				return {
					...current,
					savedProfile: savedProvider,
					savedProfileSeq: requestSeq,
					...(keyPersisted ? { apiKey: "", isReplacingKey: false } : {}),
				};
			});
			return;
		}
		const skipAutoTestNotice = describeAutoTestSkipReason(requestDraft, savedProvider, isConnectionTestableProfile);
		const skipAutoTest = skipAutoTestNotice !== null;
		// 只用回包刷新这一个档案，其他草稿与用途/通知设置原样保留。
		patchProviderDraft(draftKey, () => ({
			...providerDraft(savedProvider, true, draftKey),
			requestSeq,
			savedProfileSeq: requestSeq,
			runState: {
				status: "saved",
				savedAt: new Date().toISOString(),
				...(skipAutoTestNotice && isConnectionTestableProfile(savedProvider) ? { notice: skipAutoTestNotice } : {}),
			},
		}));
		if (!skipAutoTest && isConnectionTestableProfile(savedProvider)) await testProviderByDraftKey(draftKey);
	}
	// 单档和整窗保存都要更新基线，未保存的手选路由始终优先。
	function mergeSavedRoute(sharedRoute: AuxiliaryAiSettings["sharedRoute"], baseline: AuxiliaryAiSettings | null) {
		setSavedAuxiliaryAi((current) => current && { ...current, sharedRoute });
		setAuxiliaryAi((current) => mergeSharedRouteDraft(current, baseline, sharedRoute));
	}

	async function save(): Promise<"saved" | "cancelled" | "unchanged"> {
		if (!hasUnsavedChanges) return "unchanged";
		if (!settings) throw new Error(loadError || "AI 与语音设置仍在加载");
		// 写入前校验草稿的最终状态：只拦本次新引入的绑定问题，否则会先写 provider、再被 settings 校验拒绝而半保存。
		const newlyIntroducedPurposeBindingProblems = listNewlyIntroducedNotificationIntelligencePurposeBindingProblems(
			savedSettings
				? findNotificationIntelligencePurposeBindingProblems(
						activeBindings(savedSettings),
						providerDrafts.flatMap((draft) => (draft.savedProfile ? [draft.savedProfile] : [])),
					)
				: [],
			purposeBindingProblems,
		);
		if (newlyIntroducedPurposeBindingProblems.length > 0)
			throw new Error(
				newlyIntroducedPurposeBindingProblems.map(describeNotificationIntelligencePurposeBindingProblem).join("；"),
			);
		const savedAiProviderIds = savedAuxiliaryAi
			? listAuxiliaryAiBoundProviderIds(savedAuxiliaryAi)
			: new Set<string>();
		const savedActiveAiProviderIds = savedAuxiliaryAi
			? listAuxiliaryAiBoundProviderIds(savedAuxiliaryAi, legacyDefaultAiRoutes)
			: savedAiProviderIds;
		const aiProviderIds = auxiliaryAi ? listAuxiliaryAiBoundProviderIds(auxiliaryAi) : new Set<string>();
		for (const { profile, savedProfile } of providerDrafts) {
			if (!savedActiveAiProviderIds.has(profile.modelProviderId) || !savedProfile) continue;
			const problem = describeAuxiliaryAiProviderProblem(profile.modelProviderId, profile);
			if (problem && !describeAuxiliaryAiProviderProblem(profile.modelProviderId, savedProfile))
				throw new Error(`${problem}，请先解除用途绑定`);
		}
		for (const providerId of aiProviderIds) {
			if (savedAiProviderIds.has(providerId)) continue;
			const problem = describeAuxiliaryAiProviderProblem(
				providerId,
				providerDrafts.find(({ profile }) => profile.modelProviderId === providerId)?.profile,
			);
			if (problem) throw new Error(problem);
		}
		const boundProviderIds = [
			settings.taskNameSuggestionBinding,
			settings.independentTaskCreationDraftGenerationBinding,
			settings.notificationAssessmentBinding,
			settings.notificationSpeechBinding,
		].map((binding) => binding?.modelProviderId);
		const changedProviders = providerDrafts.filter(
			(draft) =>
				draft.changed ||
				(!draft.savedProfile &&
					(aiProviderIds.has(draft.profile.modelProviderId) ||
						boundProviderIds.includes(draft.profile.modelProviderId))),
		);
		const providerIds = providerDrafts
			.filter((draft) => draft.changed || draft.savedProfile)
			.map((draft) => draft.profile.modelProviderId);
		if (new Set(providerIds).size !== providerIds.length) throw new Error("Provider ID 重复，请使用不同的 ID");
		for (const draft of changedProviders) {
			const idProblem = describeModelProviderIdProblem(draft.profile.modelProviderId);
			if (idProblem) throw new Error(`档案「${draft.profile.displayName}」的 Provider ID ${idProblem}`);
		}
		// 整窗 Save 同样要拦覆写：用户可能输完新 key 直接点底部 Save。取消则一个请求都不发。
		const overwriteTargets = changedProviders.flatMap((draft) => overwriteTargetFor(draft) ?? []);
		if (overwriteTargets.length > 0 && !(await requestOverwriteConfirmation(overwriteTargets))) return "cancelled";
		let nextAi = auxiliaryAi;
		let baseline = savedAuxiliaryAi;
		// 先保存凭据，再保存引用它的用途绑定；失败保留草稿，允许重试。
		for (const draft of changedProviders) {
			let provider: NotificationProviderProfile;
			try {
				const result = await notificationIntelligenceClient().saveProvider.mutate({
					...providerSaveRequest(draft),
					...(revision.current && { revision: revision.current }),
				});
				revision.current = result.revision;
				provider = result.provider;
				if (result.sharedRoute) {
					mergeSavedRoute(result.sharedRoute, baseline);
					nextAi = mergeSharedRouteDraft(nextAi, baseline, result.sharedRoute);
					if (baseline) baseline = { ...baseline, sharedRoute: result.sharedRoute };
				}
			} catch (error) {
				throw new Error(
					`档案「${draft.profile.displayName}（${draft.profile.modelProviderId}）」保存失败：${describeSaveRequestError(error)}`,
				);
			}
			// 每写成功一个档案立即用回包刷新它：后续步骤失败时，重试看到的是已落盘的尾号，覆写确认不会被绕过。
			commitProviderDrafts((current) =>
				current.map((candidate) =>
					candidate.draftKey === draft.draftKey ? providerDraft(provider, true, candidate.draftKey) : candidate,
				),
			);
		}
		if (
			JSON.stringify(settings) !== JSON.stringify(savedSettings) ||
			JSON.stringify(nextAi) !== JSON.stringify(baseline)
		) {
			const systemPrompts = nextAi
				? Object.fromEntries(Object.entries(nextAi.systemPrompts).filter(([, prompt]) => prompt.trim()))
				: {};
			await notificationIntelligenceClient().saveSettings.mutate({
				...(revision.current && { revision: revision.current }),
				...settings,
				auxiliaryAi: nextAi ? { ...nextAi, systemPrompts } : undefined,
			});
		}
		if (browserVoiceUri !== savedBrowserVoiceUri) localStorage.setItem(browserVoiceStorageKey, browserVoiceUri);
		const refreshed = await notificationIntelligenceClient().getSettings.query();
		commitProviderDrafts((current) =>
			current.map((draft) => {
				const saved = refreshed.providers.find(
					(profile) => profile.modelProviderId === draft.profile.modelProviderId,
				);
				return saved ? providerDraft(saved, true, draft.draftKey) : draft;
			}),
		);
		revision.current = refreshed.revision;
		setSavedSettings(refreshed.settings);
		setSettings(refreshed.settings);
		setAuxiliaryAi(refreshed.auxiliaryAi ?? null);
		setSavedAuxiliaryAi(refreshed.auxiliaryAi ?? null);
		setLegacyDefaultAiRoutes(refreshed.legacyDefaultAiRoutes ?? {});
		setSavedBrowserVoiceUri(browserVoiceUri);
		return "saved";
	}
	return {
		hasSyncDevice,
		setHasSyncDevice,
		revision: revision.current,
		refresh: () => refresh((g) => g + 1),
		settings,
		setSettings,
		auxiliaryAi,
		setAuxiliaryAi,
		legacyDefaultAiRoutes,
		providerPresets,
		defaultSystemPrompts,
		savedSettings,
		savedAuxiliaryAi,
		savedProviders: providerDrafts.flatMap((draft) => (draft.savedProfile ? [draft.savedProfile] : [])),
		isAnyProviderSaving: providerDrafts.some(
			(draft) => draft.runState.status === "saving" || draft.runState.status === "confirming_overwrite",
		),
		loadError,
		hasUnsavedChanges,
		purposeBindingProblems,
		save,
		saveSingleProvider,
		testSingleProvider,
		overwriteConfirmation,
		resolveOverwriteConfirmation,
		providers: providerDrafts.map((draft) => draft.profile),
		getProviderEditor: (providerIndex: number) => {
			const selectedProviderDraft = providerDrafts[providerIndex];
			if (!selectedProviderDraft) return null;
			return {
				profile: selectedProviderDraft.profile,
				savedProfile: selectedProviderDraft.savedProfile,
				apiKey: selectedProviderDraft.apiKey,
				deleteSavedCredential: selectedProviderDraft.deleteSavedCredential,
				draftKey: selectedProviderDraft.draftKey,
				connectionTestModel: selectedProviderDraft.savedProfile
					? resolveConnectionTestModel(selectedProviderDraft.savedProfile)
					: null,
				/** 除本档案外已被占用的 id（其他档案与所有用途引用），一键规范化建议需避开。 */
				occupiedProviderIds: listOccupiedProviderIds(selectedProviderDraft.draftKey),
				changed: selectedProviderDraft.changed,
				localOnly: selectedProviderDraft.localOnly ?? false,
				setLocalOnly: (localOnly: boolean) =>
					patchProviderDraft(selectedProviderDraft.draftKey, (current) => ({
						...current,
						localOnly,
						changed: true,
					})),
				isReplacingKey: selectedProviderDraft.isReplacingKey,
				runState: selectedProviderDraft.runState,
				startReplacingKey: () =>
					patchProviderDraft(selectedProviderDraft.draftKey, (current) => ({ ...current, isReplacingKey: true })),
				cancelReplacingKey: () =>
					patchProviderDraft(selectedProviderDraft.draftKey, (current) => {
						const changed = current.savedProfile
							? current.deleteSavedCredential ||
								JSON.stringify(current.profile) !== JSON.stringify(current.savedProfile)
							: current.changed;
						return {
							...current,
							apiKey: "",
							isReplacingKey: false,
							changed,
							// 改动全部撤回时，「测试结果已失效」不再成立。
							runState: !changed && current.runState.status === "stale" ? { status: "idle" } : current.runState,
						};
					}),
				saveSingle: () => saveSingleProvider(providerIndex),
				testSingle: () => testSingleProvider(providerIndex),
				setProfile: (requestedProfile: NotificationProviderProfile) => {
					let profile = requestedProfile;
					let modelProviderIdFollowsDisplayName = selectedProviderDraft.modelProviderIdFollowsDisplayName;
					if (!selectedProviderDraft.savedProfile) {
						if (requestedProfile.modelProviderId !== selectedProviderDraft.profile.modelProviderId)
							modelProviderIdFollowsDisplayName = false;
						else if (
							modelProviderIdFollowsDisplayName &&
							requestedProfile.displayName !== selectedProviderDraft.profile.displayName
						)
							profile = {
								...requestedProfile,
								modelProviderId: generateCustomProviderId(
									requestedProfile.displayName,
									listOccupiedProviderIds(selectedProviderDraft.draftKey),
									providerIndex + 1,
								),
							};
					}
					const previousId = selectedProviderDraft.profile.modelProviderId;
					if (previousId !== profile.modelProviderId) {
						setAuxiliaryAi((current) => {
							if (!current) return current;
							type Route = AuxiliaryAiSettings["sharedRoute"];
							const changeBinding = (binding: Route["preferred"], saved: Route["preferred"] | undefined) =>
								binding?.modelProviderId === previousId && saved?.modelProviderId !== previousId
									? { ...binding, modelProviderId: profile.modelProviderId }
									: binding;
							const changeRoute = (route: Route, saved: Route | null | undefined) => ({
								preferred: changeBinding(route.preferred, saved?.preferred),
								fallback: changeBinding(route.fallback, saved?.fallback),
							});
							return {
								...current,
								sharedRoute: changeRoute(current.sharedRoute, savedAuxiliaryAi?.sharedRoute),
								purposeRoutes: Object.fromEntries(
									Object.entries(current.purposeRoutes).map(([purpose, route]) => [
										purpose,
										route &&
											changeRoute(
												route,
												savedAuxiliaryAi?.purposeRoutes[purpose as keyof typeof current.purposeRoutes],
											),
									]),
								),
							};
						});
						setSettings((current) => {
							if (!current) return current;
							const next = { ...current };
							for (const key of [
								"taskNameSuggestionBinding",
								"independentTaskCreationDraftGenerationBinding",
								"notificationAssessmentBinding",
								"notificationSpeechBinding",
							] as const) {
								const binding = current[key];
								if (
									binding?.modelProviderId === previousId &&
									savedSettings?.[key]?.modelProviderId !== previousId
								)
									next[key] = { ...binding, modelProviderId: profile.modelProviderId };
							}
							return next;
						});
					}
					updateProvider(providerIndex, { profile, modelProviderIdFollowsDisplayName });
				},
				setApiKey: (apiKey: string) => {
					if (apiKey.trim()) {
						updateProvider(providerIndex, { apiKey, deleteSavedCredential: false });
						return;
					}
					// 只有空白不算改动：按其余字段重算 changed，测试结果也不因此失效。
					patchProviderDraft(selectedProviderDraft.draftKey, (current) => {
						const changed = current.savedProfile
							? JSON.stringify(current.profile) !== JSON.stringify(current.savedProfile)
							: current.changed;
						return {
							...current,
							apiKey,
							deleteSavedCredential: false,
							changed,
							runState: !changed && current.runState.status === "stale" ? { status: "idle" } : current.runState,
						};
					});
				},
				toggleCredentialDeletion: () =>
					updateProvider(providerIndex, {
						apiKey: "",
						isReplacingKey: false,
						deleteSavedCredential: !selectedProviderDraft.deleteSavedCredential,
					}),
			};
		},
		addProvider: (
			providerProtocol: NotificationProviderProfile["providerProtocol"],
			preset?: AuxiliaryAiProviderPreset,
		) => {
			const existing = preset
				? providerDrafts.findIndex(
						(draft) => !draft.savedProfile && draft.profile.adapterId === preset.id && !draft.changed,
					)
				: -1;
			if (existing >= 0) return existing;
			const occupiedProviderIds = listOccupiedProviderIds();
			const displayName =
				preset?.name ?? (providerProtocol === "openai_compatible" ? "新语言模型服务" : "新语音服务");
			let modelProviderId: string;
			if (preset) {
				let suffix = 2;
				while (occupiedProviderIds.has(`${preset.id}-${suffix}`)) suffix++;
				modelProviderId = occupiedProviderIds.has(preset.id) ? `${preset.id}-${suffix}` : preset.id;
			} else {
				modelProviderId = generateCustomProviderId(displayName, occupiedProviderIds, providerDrafts.length + 1);
			}
			commitProviderDrafts((current) => [
				...current,
				{
					...providerDraft(
						{
							...emptyProvider,
							providerProtocol,
							modelProviderId,
							displayName,
							adapterId:
								preset?.id ?? (providerProtocol === "openai_compatible" ? "openai_compatible" : undefined),
							baseUrl: preset?.baseUrl,
						},
						false,
					),
					modelProviderIdFollowsDisplayName: !preset,
				},
			]);
			return providerDrafts.length;
		},
		browserVoiceUri,
		setBrowserVoiceUri,
	};
}
