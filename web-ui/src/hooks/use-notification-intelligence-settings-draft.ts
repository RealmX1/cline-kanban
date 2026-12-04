import {
	describeAuxiliaryAiProviderProblem,
	describeNotificationIntelligencePurposeBindingProblem,
	findNotificationIntelligencePurposeBindingProblems,
	listAuxiliaryAiBoundProviderIds,
	listNewlyIntroducedNotificationIntelligencePurposeBindingProblems,
} from "@runtime-notification-intelligence-purpose-binding-problems";
import { useEffect, useState } from "react";
import {
	type AuxiliaryAiLegacyDefaultRoutes,
	type AuxiliaryAiProviderPreset,
	type AuxiliaryAiSettings,
	type AuxiliaryAiSystemPrompts,
	type NotificationIntelligenceSettings,
	type NotificationProviderProfile,
	notificationIntelligenceClient,
} from "@/runtime/notification-intelligence-query";

const emptyProvider: NotificationProviderProfile = {
	modelProviderId: "deepinfra",
	displayName: "DeepInfra",
	providerProtocol: "deepinfra",
	credentialSource: "system_credential_store",
	alibabaRegion: "beijing",
	credentialConfigured: false,
	credentialStatusMessage: null,
};
const browserVoiceStorageKey = "kanban-notification-browser-voice-uri";
type ProviderDraft = {
	profile: NotificationProviderProfile;
	savedProfile?: NotificationProviderProfile;
	apiKey: string;
	deleteSavedCredential: boolean;
	changed: boolean;
};
const providerDraft = (profile: NotificationProviderProfile, saved = true): ProviderDraft => ({
	profile,
	savedProfile: saved ? profile : undefined,
	apiKey: "",
	deleteSavedCredential: false,
	changed: false,
});

export function useNotificationIntelligenceSettingsDraft(open: boolean) {
	const [settings, setSettings] = useState<NotificationIntelligenceSettings | null>(null);
	const [auxiliaryAi, setAuxiliaryAi] = useState<AuxiliaryAiSettings | null>(null);
	const [savedAuxiliaryAi, setSavedAuxiliaryAi] = useState<AuxiliaryAiSettings | null>(null);
	const [legacyDefaultAiRoutes, setLegacyDefaultAiRoutes] = useState<AuxiliaryAiLegacyDefaultRoutes>({});
	const [providerPresets, setProviderPresets] = useState<AuxiliaryAiProviderPreset[]>([]);
	const [defaultSystemPrompts, setDefaultSystemPrompts] = useState<AuxiliaryAiSystemPrompts | null>(null);
	const [savedSettings, setSavedSettings] = useState<NotificationIntelligenceSettings | null>(null);
	const [providerDrafts, setProviderDrafts] = useState<ProviderDraft[]>([]);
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
		setProviderDrafts([]);
		setLoadError("");
		if (!open) return;
		let cancelled = false;
		const voice = localStorage.getItem(browserVoiceStorageKey) ?? "";
		setBrowserVoiceUri(voice);
		setSavedBrowserVoiceUri(voice);
		void notificationIntelligenceClient()
			.getSettings.query()
			.then((result) => {
				if (cancelled) return;
				setSettings(result.settings);
				setSavedSettings(result.settings);
				setAuxiliaryAi(result.auxiliaryAi ?? null);
				setSavedAuxiliaryAi(result.auxiliaryAi ?? null);
				setLegacyDefaultAiRoutes(result.legacyDefaultAiRoutes ?? {});
				setProviderPresets(result.providerPresets ?? []);
				setDefaultSystemPrompts(result.defaultSystemPrompts ?? null);
				setProviderDrafts(result.providers.map((profile) => providerDraft(profile)));
			})
			.catch(() => {
				if (!cancelled) setLoadError("无法读取 AI 与语音设置，请关闭设置后重试");
			});
		return () => {
			cancelled = true;
		};
	}, [open]);
	function updateProvider(providerIndex: number, value: Partial<ProviderDraft>) {
		setProviderDrafts((current) =>
			current.map((draft, index) => (index === providerIndex ? { ...draft, ...value, changed: true } : draft)),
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
	async function save() {
		if (!hasUnsavedChanges) return;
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
		// 先保存凭据，再保存引用它的用途绑定；失败保留草稿，允许重试。
		for (const draft of changedProviders) {
			await notificationIntelligenceClient().saveProvider.mutate({
				profile: { ...draft.profile, baseUrl: draft.profile.baseUrl || undefined },
				apiKey: draft.apiKey.trim() || undefined,
				deleteSavedCredential: draft.deleteSavedCredential || undefined,
			});
		}
		if (
			JSON.stringify(settings) !== JSON.stringify(savedSettings) ||
			JSON.stringify(auxiliaryAi) !== JSON.stringify(savedAuxiliaryAi)
		) {
			const systemPrompts = auxiliaryAi
				? Object.fromEntries(Object.entries(auxiliaryAi.systemPrompts).filter(([, prompt]) => prompt.trim()))
				: {};
			await notificationIntelligenceClient().saveSettings.mutate({
				...settings,
				auxiliaryAi: auxiliaryAi ? { ...auxiliaryAi, systemPrompts } : undefined,
			});
		}
		if (browserVoiceUri !== savedBrowserVoiceUri) localStorage.setItem(browserVoiceStorageKey, browserVoiceUri);
		const refreshed = await notificationIntelligenceClient().getSettings.query();
		setProviderDrafts((current) =>
			current.map((draft) => {
				const saved = refreshed.providers.find(
					(profile) => profile.modelProviderId === draft.profile.modelProviderId,
				);
				return saved ? providerDraft(saved) : draft;
			}),
		);
		setSavedSettings(refreshed.settings);
		setSettings(refreshed.settings);
		setAuxiliaryAi(refreshed.auxiliaryAi ?? null);
		setSavedAuxiliaryAi(refreshed.auxiliaryAi ?? null);
		setLegacyDefaultAiRoutes(refreshed.legacyDefaultAiRoutes ?? {});
		setSavedBrowserVoiceUri(browserVoiceUri);
	}
	return {
		settings,
		setSettings,
		auxiliaryAi,
		setAuxiliaryAi,
		legacyDefaultAiRoutes,
		providerPresets,
		defaultSystemPrompts,
		savedSettings,
		loadError,
		hasUnsavedChanges,
		purposeBindingProblems,
		save,
		providers: providerDrafts.map((draft) => draft.profile),
		getProviderEditor: (providerIndex: number) => {
			const selectedProviderDraft = providerDrafts[providerIndex];
			if (!selectedProviderDraft) return null;
			return {
				profile: selectedProviderDraft.profile,
				savedProfile: selectedProviderDraft.savedProfile,
				apiKey: selectedProviderDraft.apiKey,
				deleteSavedCredential: selectedProviderDraft.deleteSavedCredential,
				setProfile: (profile: NotificationProviderProfile) => {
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
					updateProvider(providerIndex, { profile });
				},
				setApiKey: (apiKey: string) => updateProvider(providerIndex, { apiKey, deleteSavedCredential: false }),
				toggleCredentialDeletion: () =>
					updateProvider(providerIndex, {
						apiKey: "",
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
			// 自动 id 也要避开用途绑定引用的 id：撞上悬空绑定会把历史 not_found 问题变成「新引入」而锁死保存。
			const occupiedProviderIds = new Set([
				...providerDrafts.map((draft) => draft.profile.modelProviderId),
				...[settings, savedSettings].flatMap((candidate) =>
					candidate
						? [
								candidate.taskNameSuggestionBinding,
								candidate.independentTaskCreationDraftGenerationBinding,
								candidate.notificationAssessmentBinding,
								candidate.notificationSpeechBinding,
							].flatMap((binding) => (binding ? [binding.modelProviderId] : []))
						: [],
				),
			]);
			let suffix = preset ? 2 : providerDrafts.length + 1;
			const idPrefix = preset?.id ?? "provider";
			while (occupiedProviderIds.has(`${idPrefix}-${suffix}`)) suffix++;
			const modelProviderId = preset && !occupiedProviderIds.has(preset.id) ? preset.id : `${idPrefix}-${suffix}`;
			setProviderDrafts((current) => [
				...current,
				{
					...providerDraft(
						{
							...emptyProvider,
							providerProtocol,
							modelProviderId,
							displayName:
								preset?.name ?? (providerProtocol === "openai_compatible" ? "新语言模型服务" : "新语音服务"),
							adapterId:
								preset?.id ?? (providerProtocol === "openai_compatible" ? "openai_compatible" : undefined),
							baseUrl: preset?.baseUrl,
						},
						false,
					),
				},
			]);
			return providerDrafts.length;
		},
		browserVoiceUri,
		setBrowserVoiceUri,
	};
}
