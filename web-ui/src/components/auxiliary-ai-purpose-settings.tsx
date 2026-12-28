import { useId, useState } from "react";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import type { useNotificationIntelligenceSettingsDraft } from "@/hooks/use-notification-intelligence-settings-draft";
import type {
	AuxiliaryAiProviderPreset,
	AuxiliaryAiSettings,
	AuxiliaryAiSystemPrompts,
	NotificationProviderProfile,
} from "@/runtime/notification-intelligence-query";

type Purpose = keyof AuxiliaryAiSystemPrompts;
type Route = AuxiliaryAiSettings["sharedRoute"];
type Binding = NonNullable<Route["preferred"]>;
type Reasoning = Binding["reasoning"];

// 尾号只对已保存的来源成立：草稿切换了来源但未保存时，不把旧来源的尾号拼到新来源名上。
function describeRouteProviderCredential(
	provider: NotificationProviderProfile | null | undefined,
	savedProvider: NotificationProviderProfile | undefined,
) {
	if (provider && savedProvider && provider.credentialSource !== savedProvider.credentialSource)
		return "凭据来源待保存";
	if (!provider?.credentialConfigured) return "凭据待配置";
	return `凭据已配置（${provider.credentialTail ?? "不回显"} · ${provider.credentialSource === "environment" ? "环境变量" : "钥匙串"}）`;
}

const purposeLabels = {
	task_name_suggestion: "任务起名",
	conversation_session_naming: "协作会话起名",
	task_topic_classification: "任务话题",
	task_project_assignment_analysis: "项目归属",
	task_lookup_candidate_recall: "查卡 · 召回",
	task_lookup_candidate_explanation: "查卡 · 解释",
	task_lookup_conversation: "查卡 · 对话",
	task_indexing_support_relation_analysis: "关系分析",
	mainline_train_failure_assessment: "列车故障评估",
	backlog_task_start_readiness_assessment: "启动复核",
	independent_task_creation_draft_generation: "独立任务草稿",
	notification_assessment: "通知判断与摘要",
} satisfies Record<Purpose, string>;

const reasoningLabels = {
	kanban_default: "Kanban 默认",
	provider_default: "服务商默认",
	none: "关闭思考",
	minimal: "Minimal",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra High",
	max: "Max",
} satisfies Record<Reasoning, string>;

const inputClassName = "w-full rounded border border-border bg-surface-0 px-2 py-1.5 text-sm text-text-primary";

// 能力（推理档位）先查在架模型、再查上游已下架的条目：已保存绑定仍可能用下架模型，查不到会误放开全部档位。
// 建议列表只渲染在架 models。
function findPresetModel(preset: AuxiliaryAiProviderPreset | undefined, modelId: string | null | undefined) {
	return (
		preset?.models.find((model) => model.id === modelId) ??
		preset?.retiredModels?.find((model) => model.id === modelId)
	);
}

function RouteEditor({
	route,
	onChange,
	providers,
	savedProviders,
	presets,
	label,
}: {
	route: Route;
	onChange: (route: Route) => void;
	providers: NotificationProviderProfile[];
	savedProviders: NotificationProviderProfile[];
	presets: AuxiliaryAiProviderPreset[];
	label: string;
}) {
	const id = useId();
	const textProviders = providers.filter((provider) => provider.providerProtocol === "openai_compatible");
	function getProvider(providerId: string) {
		return providers.find((provider) => provider.modelProviderId === providerId);
	}
	return (
		<div className="grid gap-3 md:grid-cols-2">
			{(["preferred", "fallback"] as const).map((slot) => {
				const selected = route[slot];
				const candidate = selected && getProvider(selected.modelProviderId);
				const provider = candidate?.providerProtocol === "openai_compatible" ? candidate : null;
				const preset = presets.find((preset) => preset.id === provider?.adapterId);
				const models = preset?.models ?? [];
				const model = findPresetModel(preset, selected?.modelId ?? provider?.defaultModelId);
				const role = slot === "preferred" ? "首选" : "备用";
				const modelListId = `${id}-${slot}-models`;
				const otherSlot = slot === "preferred" ? "fallback" : "preferred";
				const other = route[otherSlot];
				const availableReasoning: Reasoning[] = [
					"kanban_default",
					"provider_default",
					...(model?.reasoning ??
						(provider ? (["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const) : [])),
				];
				function selectProvider(providerId: string) {
					const binding = providerId
						? ({ modelProviderId: providerId, modelId: null, reasoning: "kanban_default" } as const)
						: null;
					onChange(
						other?.modelProviderId === providerId
							? { ...route, [slot]: other, [otherSlot]: selected }
							: { ...route, [slot]: binding },
					);
				}
				return (
					<div key={slot} className="space-y-2 rounded border border-border p-3">
						<label className="block" htmlFor={`${id}-${slot}-provider`}>
							{role} Provider
							<NativeSelect
								fill
								id={`${id}-${slot}-provider`}
								aria-label={`${label}${role} Provider`}
								value={selected?.modelProviderId ?? ""}
								onChange={(event) => selectProvider(event.target.value)}
							>
								<option value="">未设置</option>
								{textProviders.map((provider) => (
									<option key={provider.modelProviderId} value={provider.modelProviderId}>
										{provider.displayName}
										{textProviders.some(
											(other) => other !== provider && other.displayName === provider.displayName,
										) && ` · ${provider.modelProviderId}`}
									</option>
								))}
								{selected && !provider && (
									<option value={selected.modelProviderId}>
										{selected.modelProviderId}（{candidate ? "已失效" : "尚未添加档案"}）
									</option>
								)}
							</NativeSelect>
						</label>
						{selected && (
							<>
								<label className="block">
									模型 ID
									<input
										aria-label={`${label}${role}模型`}
										className={inputClassName}
										list={modelListId}
										placeholder={provider?.defaultModelId ?? "选择或输入模型 ID"}
										value={selected.modelId ?? ""}
										onChange={(event) => {
											const modelId = event.target.value || null;
											const nextModel = findPresetModel(preset, modelId ?? provider?.defaultModelId);
											onChange({
												...route,
												[slot]: {
													...selected,
													modelId,
													reasoning:
														selected.reasoning !== "provider_default" &&
														nextModel &&
														!nextModel.reasoning.includes(selected.reasoning)
															? "kanban_default"
															: selected.reasoning,
												},
											});
										}}
									/>
								</label>
								<datalist id={modelListId}>
									{models.map((model) => (
										<option key={model.id} value={model.id}>
											{model.name}
										</option>
									))}
								</datalist>
								<label className="block" htmlFor={`${id}-${slot}-effort`}>
									Reasoning effort
									<NativeSelect
										fill
										id={`${id}-${slot}-effort`}
										aria-label={`${label}${role} Reasoning effort`}
										value={selected.reasoning}
										onChange={(event) =>
											onChange({
												...route,
												[slot]: { ...selected, reasoning: event.target.value as Reasoning },
											})
										}
									>
										{availableReasoning.map((level) => (
											<option key={level} value={level}>
												{reasoningLabels[level]}
											</option>
										))}
										{!availableReasoning.includes(selected.reasoning) && (
											<option value={selected.reasoning}>
												{reasoningLabels[selected.reasoning]}（已保存）
											</option>
										)}
									</NativeSelect>
								</label>
								<p className="text-text-secondary">
									{describeRouteProviderCredential(
										provider,
										savedProviders.find((saved) => saved.modelProviderId === provider?.modelProviderId),
									)}
								</p>
							</>
						)}
					</div>
				);
			})}
		</div>
	);
}

export function AuxiliaryAiPurposeSettings({
	draft,
	disabled,
}: {
	draft: ReturnType<typeof useNotificationIntelligenceSettingsDraft>;
	disabled: boolean;
}) {
	const purposeId = useId();
	const [purpose, setPurpose] = useState<Purpose>("task_name_suggestion");
	const { auxiliaryAi, defaultSystemPrompts, legacyDefaultAiRoutes, providerPresets, setAuxiliaryAi } = draft;
	if (!auxiliaryAi || !defaultSystemPrompts) return null;
	const providers = draft.providers;
	const route = auxiliaryAi.purposeRoutes[purpose];
	const legacyRoute = route === undefined ? legacyDefaultAiRoutes[purpose] : undefined;
	const effectiveRoute = route ?? legacyRoute ?? auxiliaryAi.sharedRoute;
	const prompt = auxiliaryAi.systemPrompts[purpose];

	function patchPurposeRoute(next: Route | null) {
		setAuxiliaryAi((current) => {
			if (!current) return current;
			return { ...current, purposeRoutes: { ...current.purposeRoutes, [purpose]: next } };
		});
	}
	function patchPrompt(next: string | undefined) {
		setAuxiliaryAi((current) => {
			if (!current) return current;
			const systemPrompts = { ...current.systemPrompts };
			if (next === undefined || next === defaultSystemPrompts?.[purpose]) delete systemPrompts[purpose];
			else systemPrompts[purpose] = next;
			return { ...current, systemPrompts };
		});
	}
	return (
		<fieldset disabled={disabled} className="space-y-4 rounded-lg border border-border bg-surface-0 p-4">
			<legend className="px-1 text-base font-semibold">语言模型用途</legend>
			<h4 className="font-medium">共享默认配置</h4>
			<RouteEditor
				route={auxiliaryAi.sharedRoute}
				providers={providers}
				savedProviders={draft.savedProviders}
				presets={providerPresets}
				label="共享"
				onChange={(sharedRoute) => setAuxiliaryAi((current) => current && { ...current, sharedRoute })}
			/>
			<label className="block" htmlFor={purposeId}>
				按用途查看
				<NativeSelect
					id={purposeId}
					aria-label="按用途查看"
					fill
					value={purpose}
					onChange={(event) => setPurpose(event.target.value as Purpose)}
				>
					{Object.entries(purposeLabels).map(([id, title]) => (
						<option key={id} value={id}>
							{title}
							{auxiliaryAi.purposeRoutes[id as Purpose] ? " · 自定义路由" : ""}
							{auxiliaryAi.systemPrompts[id as Purpose] ? " · 自定义提示词" : ""}
						</option>
					))}
				</NativeSelect>
			</label>
			<label className="flex items-center gap-2">
				<input
					type="checkbox"
					checked={Boolean(route)}
					onChange={(event) => patchPurposeRoute(event.target.checked ? effectiveRoute : null)}
				/>
				为{purposeLabels[purpose]}单独设置 Provider、模型与推理强度
			</label>
			{route ? (
				<RouteEditor
					route={route}
					onChange={patchPurposeRoute}
					providers={providers}
					savedProviders={draft.savedProviders}
					presets={providerPresets}
					label="用途"
				/>
			) : (
				<p className="text-text-secondary">
					{legacyRoute ? "沿用旧版默认" : "继承共享配置"} ·{" "}
					{[effectiveRoute.preferred, effectiveRoute.fallback]
						.filter((binding): binding is Binding => binding !== null)
						.map((binding) => {
							const provider = providers.find((entry) => entry.modelProviderId === binding.modelProviderId);
							return `${provider?.displayName ?? binding.modelProviderId} / ${binding.modelId ?? provider?.defaultModelId ?? "模型待配置"} / ${reasoningLabels[binding.reasoning]}`;
						})
						.join(" → ") || "尚未配置"}
				</p>
			)}
			{legacyRoute && <Button onClick={() => patchPurposeRoute(null)}>使用共享配置</Button>}
			<label className="block">
				{purposeLabels[purpose]} System Prompt
				<textarea
					className={inputClassName}
					maxLength={24_000}
					rows={8}
					placeholder="留空恢复内置提示词"
					value={prompt ?? defaultSystemPrompts[purpose]}
					onChange={(event) => patchPrompt(event.target.value)}
				/>
			</label>
			{purpose === "backlog_task_start_readiness_assessment" && (
				<p className="text-text-secondary">
					运行时会在内置或自定义提示词后追加来源规则，防止将任务材料或复核建议误作用户指令。
				</p>
			)}
			{purpose === "notification_assessment" && (
				<p className="text-text-secondary">
					可用变量 {["{{language}}", "{{spokenLengthLimit}}", "{{spokenRangeExample}}"].join("、")}
				</p>
			)}
			<Button disabled={prompt === undefined} onClick={() => patchPrompt(undefined)}>
				恢复默认提示词
			</Button>
		</fieldset>
	);
}
