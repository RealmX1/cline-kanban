// 用途绑定与 provider 档案之间的引用完整性判定。服务端保存校验、设置页写入前校验与失效提示共用这一处，
// 且只把「本次新引入」的问题当作拒绝理由：已落盘的历史坏绑定只提示，不能锁死其它字段的保存。
import {
	type AuxiliaryAiPurpose,
	type AuxiliaryAiRoute,
	type AuxiliaryAiSettings,
	auxiliaryAiPurposes,
} from "./auxiliary-ai-settings-contract";
import type {
	KanbanModelProviderProfile,
	NotificationIntelligenceSettings,
} from "./notification-intelligence-settings-contract";

export function listAuxiliaryAiBoundProviderIds(
	settings: AuxiliaryAiSettings,
	legacyRoutes: Partial<Record<keyof AuxiliaryAiSettings["purposeRoutes"], AuxiliaryAiRoute>> = {},
): Set<string> {
	const routes = [
		settings.sharedRoute,
		...Object.values(settings.purposeRoutes),
		...Object.entries(legacyRoutes).flatMap(([purpose, route]) =>
			settings.purposeRoutes[purpose as keyof typeof legacyRoutes] === undefined ? [route] : [],
		),
	];
	return new Set(
		routes.flatMap((route) =>
			[route?.preferred, route?.fallback].flatMap((binding) => (binding ? [binding.modelProviderId] : [])),
		),
	);
}

/** 「测试连接」将用的模型及其来源。 */
export type ProviderConnectionTestModel = {
	modelId: string;
	source: "requested" | "purpose_route" | "default_model";
};

/**
 * 生效用途路由里绑定到该 Provider 且指定了模型的 binding 的模型 ID。生效规则与业务调用
 * （readAuxiliaryAiPurposeConfiguration）一致：用途路由为对象时用它；为 null 继承共享路由；未设置（undefined）时
 * 有旧版隐式路由就用它，否则继承共享路由。共享路由只在至少一个用途实际继承它时才参与；查找顺序为共享路由，再按
 * 用途在契约中的枚举顺序（不依赖对象键的插入顺序），各自先首选后备用。只返回显式选择的模型，不猜预设。
 */
export function findEffectiveRoutedModelIdForProvider(
	modelProviderId: string,
	settings: AuxiliaryAiSettings,
	legacyRoutes: Partial<Record<AuxiliaryAiPurpose, AuxiliaryAiRoute>> = {},
): string | null {
	let sharedRouteInherited = false;
	const purposeOwnRoutes: AuxiliaryAiRoute[] = [];
	for (const purpose of auxiliaryAiPurposes) {
		const route = settings.purposeRoutes[purpose];
		const effectiveOwnRoute = route === undefined ? legacyRoutes[purpose] : route;
		if (effectiveOwnRoute) purposeOwnRoutes.push(effectiveOwnRoute);
		else sharedRouteInherited = true;
	}
	for (const route of [...(sharedRouteInherited ? [settings.sharedRoute] : []), ...purposeOwnRoutes]) {
		for (const binding of [route.preferred, route.fallback]) {
			const modelId = binding?.modelId?.trim();
			if (binding?.modelProviderId === modelProviderId && modelId) return modelId;
		}
	}
	return null;
}

/**
 * 「测试连接」用哪个模型：请求显式指定 > 生效用途路由里绑定的模型 > 档案默认模型（均先 trim，空白视为未设置）。
 * 运行时探活、档案状态与设置页预告共用这一条规则，预告与实际请求才不会分叉。
 */
export function resolveProviderConnectionTestModel(input: {
	modelProviderId: string;
	requestedModelId?: string | null;
	defaultModelId?: string | null;
	auxiliaryAi: AuxiliaryAiSettings | null | undefined;
	legacyRoutes?: Partial<Record<AuxiliaryAiPurpose, AuxiliaryAiRoute>>;
}): ProviderConnectionTestModel | null {
	const requestedModelId = input.requestedModelId?.trim();
	if (requestedModelId) return { modelId: requestedModelId, source: "requested" };
	const routedModelId = input.auxiliaryAi
		? findEffectiveRoutedModelIdForProvider(input.modelProviderId, input.auxiliaryAi, input.legacyRoutes)
		: null;
	if (routedModelId) return { modelId: routedModelId, source: "purpose_route" };
	const defaultModelId = input.defaultModelId?.trim();
	return defaultModelId ? { modelId: defaultModelId, source: "default_model" } : null;
}

export function describeAuxiliaryAiProviderProblem(
	providerId: string,
	profile: Pick<KanbanModelProviderProfile, "providerProtocol" | "baseUrl" | "adapterId"> | undefined,
): string | undefined {
	if (profile?.providerProtocol !== "openai_compatible") return `请先添加语言模型 Provider ${providerId}`;
	if (!profile.baseUrl?.trim() && (!profile.adapterId || profile.adapterId === "openai_compatible"))
		return `语言模型 Provider ${providerId} 缺少 Base URL`;
}

export type NotificationIntelligencePurposeBindingKey =
	| "independentTaskCreationDraftGenerationBinding"
	| "notificationAssessmentBinding"
	| "notificationSpeechBinding";

export type NotificationIntelligencePurposeBindingProblemKind =
	| "text_purpose_provider_not_found"
	| "text_purpose_provider_not_openai_compatible"
	| "text_purpose_provider_missing_base_url"
	| "speech_purpose_provider_not_found"
	| "speech_purpose_provider_protocol_mismatch";

export type NotificationIntelligencePurposeBindingProblem = {
	purposeBindingKey: NotificationIntelligencePurposeBindingKey;
	modelProviderId: string;
	problemKind: NotificationIntelligencePurposeBindingProblemKind;
	boundProviderProtocol: KanbanModelProviderProfile["providerProtocol"] | null;
};

type ProviderProfileFieldsRelevantToPurposeBinding = {
	modelProviderId: string;
	providerProtocol: KanbanModelProviderProfile["providerProtocol"];
	baseUrl?: string | null;
};

type SettingsFieldsRelevantToPurposeBinding = Pick<
	NotificationIntelligenceSettings,
	| "independentTaskCreationDraftGenerationBinding"
	| "notificationAssessmentBinding"
	| "notificationSpeechBinding"
	| "speechMode"
	| "speechProvider"
>;

// 任务起名已走辅助 API 主备路由；历史起名绑定仍兼容读写，但不参与活动用途校验。
const ACTIVE_TEXT_PURPOSE_BINDING_KEYS = [
	"notificationAssessmentBinding",
	"independentTaskCreationDraftGenerationBinding",
] as const;

const PURPOSE_BINDING_DISPLAY_NAMES: Record<NotificationIntelligencePurposeBindingKey, string> = {
	independentTaskCreationDraftGenerationBinding: "分出独立任务草稿",
	notificationAssessmentBinding: "通知判断与摘要",
	notificationSpeechBinding: "语音合成",
};

export const PROVIDER_PROTOCOL_DISPLAY_NAMES: Record<KanbanModelProviderProfile["providerProtocol"], string> = {
	openai_compatible: "OpenAI 兼容文本模型",
	deepinfra: "DeepInfra TTS",
	alibaba: "阿里百炼 TTS",
};

export function findNotificationIntelligencePurposeBindingProblems(
	settings: SettingsFieldsRelevantToPurposeBinding,
	profiles: readonly ProviderProfileFieldsRelevantToPurposeBinding[],
): NotificationIntelligencePurposeBindingProblem[] {
	const problems: NotificationIntelligencePurposeBindingProblem[] = [];
	for (const purposeBindingKey of ACTIVE_TEXT_PURPOSE_BINDING_KEYS) {
		const binding = settings[purposeBindingKey];
		if (!binding) continue;
		const profile = profiles.find((candidate) => candidate.modelProviderId === binding.modelProviderId);
		const problemKind: NotificationIntelligencePurposeBindingProblemKind | null = !profile
			? "text_purpose_provider_not_found"
			: profile.providerProtocol !== "openai_compatible"
				? "text_purpose_provider_not_openai_compatible"
				: !profile.baseUrl
					? "text_purpose_provider_missing_base_url"
					: null;
		if (problemKind)
			problems.push({
				purposeBindingKey,
				modelProviderId: binding.modelProviderId,
				problemKind,
				boundProviderProtocol: profile?.providerProtocol ?? null,
			});
	}
	const speechBinding = settings.notificationSpeechBinding;
	if (settings.speechMode === "summary" && settings.speechProvider !== "browser" && speechBinding?.modelProviderId) {
		const profile = profiles.find((candidate) => candidate.modelProviderId === speechBinding.modelProviderId);
		const problemKind: NotificationIntelligencePurposeBindingProblemKind | null = !profile
			? "speech_purpose_provider_not_found"
			: profile.providerProtocol !== settings.speechProvider
				? "speech_purpose_provider_protocol_mismatch"
				: null;
		if (problemKind)
			problems.push({
				purposeBindingKey: "notificationSpeechBinding",
				modelProviderId: speechBinding.modelProviderId,
				problemKind,
				boundProviderProtocol: profile?.providerProtocol ?? null,
			});
	}
	return problems;
}

function purposeBindingProblemIdentity(problem: NotificationIntelligencePurposeBindingProblem): string {
	return [problem.purposeBindingKey, problem.modelProviderId, problem.problemKind].join("\u0000");
}

export function listNewlyIntroducedNotificationIntelligencePurposeBindingProblems(
	previouslyPersistedProblems: readonly NotificationIntelligencePurposeBindingProblem[],
	problemsAfterChange: readonly NotificationIntelligencePurposeBindingProblem[],
): NotificationIntelligencePurposeBindingProblem[] {
	const previouslyPersistedIdentities = new Set(previouslyPersistedProblems.map(purposeBindingProblemIdentity));
	return problemsAfterChange.filter(
		(problem) => !previouslyPersistedIdentities.has(purposeBindingProblemIdentity(problem)),
	);
}

export function describeNotificationIntelligencePurposeBindingProblem(
	problem: NotificationIntelligencePurposeBindingProblem,
): string {
	const purpose = `「${PURPOSE_BINDING_DISPLAY_NAMES[problem.purposeBindingKey]}」绑定的 provider ${problem.modelProviderId}`;
	const boundProtocol = problem.boundProviderProtocol
		? PROVIDER_PROTOCOL_DISPLAY_NAMES[problem.boundProviderProtocol]
		: "未知";
	switch (problem.problemKind) {
		case "text_purpose_provider_not_found":
		case "speech_purpose_provider_not_found":
			return `${purpose} 不存在或未配置`;
		case "text_purpose_provider_not_openai_compatible":
			return `${purpose} 服务类型为${boundProtocol}，需为 OpenAI 兼容文本模型`;
		case "text_purpose_provider_missing_base_url":
			return `${purpose} 缺少 Base URL`;
		case "speech_purpose_provider_protocol_mismatch":
			return `${purpose} 服务类型为${boundProtocol}，与所选语音来源不一致`;
	}
}
