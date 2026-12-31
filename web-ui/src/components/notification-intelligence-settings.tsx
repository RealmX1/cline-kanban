import {
	describeNotificationIntelligencePurposeBindingProblem,
	type NotificationIntelligencePurposeBindingProblem,
} from "@runtime-notification-intelligence-purpose-binding-problems";
import { useEffect, useId, useState } from "react";
import { AuxiliaryAiPurposeSettings } from "@/components/auxiliary-ai-purpose-settings";
import { ProviderSyncSettings } from "@/components/provider-sync-settings";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogBody,
	AlertDialogCancel,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/dialog";
import { NativeSelect } from "@/components/ui/native-select";
import type {
	ProviderRunState,
	useNotificationIntelligenceSettingsDraft,
} from "@/hooks/use-notification-intelligence-settings-draft";
import {
	type NotificationIntelligenceSettings,
	type NotificationProviderProfile,
	notificationIntelligenceClient,
} from "@/runtime/notification-intelligence-query";
import { detectApiKeyProviderMismatch } from "@/utils/api-key-provider-mismatch";
import { describeModelProviderIdProblem, suggestNormalizedModelProviderId } from "@/utils/model-provider-id";
import { playNotificationSummarySpeech } from "@/utils/notification-summary-speech";

const inputClassName = "w-full rounded border border-border bg-surface-0 px-2 py-1.5 text-sm text-text-primary";

type NotificationSettingsDraft = ReturnType<typeof useNotificationIntelligenceSettingsDraft>;
function formatCredentialUpdatedAt(value: string | null) {
	if (!value) return "更新时间未知";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? "更新时间未知" : `更新于 ${date.toLocaleString()}`;
}
function describeProviderRunState(
	runState: ProviderRunState,
): { text: string; tone: "neutral" | "ok" | "error" } | null {
	switch (runState.status) {
		case "idle":
			return null;
		case "confirming_overwrite":
			return { text: "等待确认覆写已存 Key…", tone: "neutral" };
		case "saving":
			return { text: "正在保存此 Provider…", tone: "neutral" };
		case "save_failed":
			return { text: `保存失败：${runState.message}`, tone: "error" };
		case "saved":
			return { text: runState.notice ? `已保存此 Provider；${runState.notice}` : "已保存此 Provider", tone: "ok" };
		case "testing":
			return { text: "正在测试连接…", tone: "neutral" };
		case "test_success": {
			const { result } = runState;
			const model = result.resolvedModelId ?? result.testedModelId ?? "默认模型";
			return {
				text: `${result.message} · 模型 ${model} · ${result.elapsedMs} ms · ${new Date(result.testedAt).toLocaleTimeString()}`,
				tone: "ok",
			};
		}
		case "test_failed":
			return {
				text: `连接失败：${runState.message}${runState.result?.testedModelId ? ` · 模型 ${runState.result.testedModelId}` : ""}`,
				tone: "error",
			};
		case "stale":
			return { text: "配置已变更，之前的测试结果已失效；保存后可重测", tone: "neutral" };
	}
}
function NotificationProviderCredentialsEditor({
	draft,
	category,
	disabled,
	selectedProviderIndex,
	setSelectedProviderIndex,
}: {
	draft: NotificationSettingsDraft;
	category: "language_model" | "speech";
	disabled: boolean;
	selectedProviderIndex?: number;
	setSelectedProviderIndex: (index: number) => void;
}) {
	const providerEditorId = useId();
	const [presetId, setPresetId] = useState("openai_compatible");
	const providerCategoryLabel = category === "language_model" ? "语言模型" : "TTS";
	const matchingProviders = draft.providers
		.map((profile, index) => ({ profile, index }))
		.filter(({ profile }) => (profile.providerProtocol === "openai_compatible") === (category === "language_model"));
	// 默认打开实际在用的档案：优先共享首选路由，其次旧版绑定，最后第一个。
	const sharedPreferredProviderId =
		category === "language_model" ? draft.savedAuxiliaryAi?.sharedRoute.preferred?.modelProviderId : undefined;
	const boundProviderId =
		category === "language_model"
			? (draft.savedSettings?.notificationAssessmentBinding?.modelProviderId ??
				draft.savedSettings?.taskNameSuggestionBinding?.modelProviderId)
			: draft.savedSettings?.notificationSpeechBinding?.modelProviderId;
	const providerIndex =
		matchingProviders.find((candidate) => candidate.index === selectedProviderIndex)?.index ??
		matchingProviders.find((candidate) => candidate.profile.modelProviderId === sharedPreferredProviderId)?.index ??
		matchingProviders.find((candidate) => candidate.profile.modelProviderId === boundProviderId)?.index ??
		matchingProviders[0]?.index;
	const editor = providerIndex === undefined ? null : draft.getProviderEditor(providerIndex);
	const profile = editor?.profile;
	const savedProfile = editor?.savedProfile;
	const preset = draft.providerPresets.find((entry) => entry.id === profile?.adapterId);
	const apiKey = editor?.apiKey ?? "";
	const setProfile = (profile: NotificationProviderProfile) => editor?.setProfile(profile);
	const setApiKey = (value: string) => editor?.setApiKey(value);
	// 钥匙串锁定或不可读时仍视为「已存 key」：替换同样走只读行与覆写确认。
	const savedKeychainCredential =
		savedProfile?.credentialSource === "system_credential_store" &&
		(savedProfile.credentialConfigured || savedProfile.credentialStored)
			? savedProfile
			: undefined;
	const trimmedApiKey = apiKey.trim();
	// 只校验可编辑的 ID（已保存档案的 ID 锁定且已通过后端校验）；不静默改写，只给一键规范化建议。
	const modelProviderIdProblem =
		profile && !savedProfile ? describeModelProviderIdProblem(profile.modelProviderId) : null;
	const normalizedModelProviderIdSuggestion =
		profile && modelProviderIdProblem
			? suggestNormalizedModelProviderId(profile.modelProviderId, editor?.occupiedProviderIds)
			: null;
	const apiKeyMismatch = trimmedApiKey
		? detectApiKeyProviderMismatch(trimmedApiKey.slice(0, 12), profile?.baseUrl)
		: null;
	// 按「保存后实际会用的 key」判断改 Base URL 时是否提示：删 key 或输入了新 key 都不提示。
	const baseUrlChanged = Boolean(savedProfile) && (profile?.baseUrl ?? "") !== (savedProfile?.baseUrl ?? "");
	const baseUrlChangeWarning =
		!baseUrlChanged || !profile || !savedProfile || editor?.deleteSavedCredential || trimmedApiKey
			? null
			: profile.credentialSource === "system_credential_store"
				? savedProfile.credentialStored ||
					(savedProfile.credentialSource === "system_credential_store" && savedProfile.credentialConfigured)
					? "钥匙串中已存的 key 会发往新域名，建议同时替换 Key"
					: null
				: savedProfile.credentialSource !== "environment" || savedProfile.credentialConfigured
					? "环境变量中的 key（如已设置）会发往新域名；保存后不会自动测试，请确认新端点可信"
					: null;
	// 钥匙串里仍保留着切到环境变量之前的旧 key：切回钥匙串写新 key 会覆写它。
	const retainedKeychainCredentialAfterSourceSwitch =
		savedProfile?.credentialSource === "environment" &&
		savedProfile.credentialStored &&
		profile?.credentialSource === "system_credential_store";
	const environmentVariableName =
		savedProfile?.credentialSource === "environment" && savedProfile.credentialEnvironmentVariableName
			? savedProfile.credentialEnvironmentVariableName
			: `KANBAN_MODEL_PROVIDER_${(profile?.modelProviderId ?? "").trim().toUpperCase().replaceAll("-", "_")}_API_KEY`;
	const runStateDescription = editor ? describeProviderRunState(editor.runState) : null;
	// ID 自动生成；只在高级设置里提供可编辑输入，供对齐环境变量名 KANBAN_MODEL_PROVIDER_<ID>_API_KEY。
	const providerIdEditor = profile ? (
		<>
			<label className="mt-2 block">
				Provider ID
				<input
					className={inputClassName}
					value={profile.modelProviderId}
					disabled={Boolean(savedProfile)}
					aria-invalid={modelProviderIdProblem ? true : undefined}
					onChange={(event) => setProfile({ ...profile, modelProviderId: event.target.value })}
				/>
			</label>
		</>
	) : null;
	// 「测试连接」将用的模型与后端同一优先级（用途路由 > 默认模型），只用于展示；后端仍以自己的解析为准。
	const connectionTestModel = editor?.connectionTestModel ?? null;
	const connectionTestBlocker =
		category !== "language_model" || !savedProfile
			? null
			: !savedProfile.baseUrl
				? "缺少 Base URL：请在高级连接设置中填写并保存"
				: !connectionTestModel
					? "没有可测试的模型：请填写「默认文本模型」，或在「语言模型用途」里为该 Provider 选择模型"
					: null;
	// 保存进行中或等待覆写确认时锁定整个档案编辑区，避免迟到回包与新编辑交错。
	const editorLocked = editor?.runState.status === "saving" || editor?.runState.status === "confirming_overwrite";
	const runBusy = editorLocked || editor?.runState.status === "testing";
	return (
		<fieldset disabled={disabled || editorLocked} className="space-y-3">
			<legend className="sr-only">{providerCategoryLabel} Provider 凭据</legend>
			<NativeSelect
				aria-label={`编辑${providerCategoryLabel} provider`}
				value={providerIndex ?? ""}
				onChange={(event) => setSelectedProviderIndex(Number(event.target.value))}
			>
				{providerIndex === undefined && <option value="">尚未配置{providerCategoryLabel} Provider</option>}
				{matchingProviders.map(({ profile, index }) => (
					<option key={index} value={index}>
						{profile.displayName} · {profile.modelProviderId}
					</option>
				))}
			</NativeSelect>
			<div className="flex flex-wrap items-end gap-2">
				{category === "language_model" && (
					<label className="block" htmlFor={`${providerEditorId}-preset`}>
						Provider 预设
						<NativeSelect
							id={`${providerEditorId}-preset`}
							value={presetId}
							onChange={(event) => setPresetId(event.target.value)}
						>
							<option value="openai_compatible">自定义 OpenAI 兼容端点</option>
							{draft.providerPresets.map((entry) => (
								<option key={entry.id} value={entry.id}>
									{entry.name}
								</option>
							))}
						</NativeSelect>
					</label>
				)}
				<Button
					onClick={() =>
						setSelectedProviderIndex(
							draft.addProvider(
								category === "language_model" ? "openai_compatible" : "deepinfra",
								category === "language_model"
									? draft.providerPresets.find((entry) => entry.id === presetId)
									: undefined,
							),
						)
					}
				>
					添加{providerCategoryLabel} Provider
				</Button>
			</div>
			{!editor || !profile ? (
				<p className="text-text-secondary">
					{category === "language_model"
						? "选择预设可带入端点和模型候选。"
						: "浏览器系统语音无需凭据；使用 DeepInfra 或阿里百炼时，在这里添加 TTS 凭据。"}
				</p>
			) : (
				<>
					<p role="status" className="text-text-secondary">
						{savedProfile
							? `已保存：${savedProfile.displayName}（${savedProfile.modelProviderId}） · ${savedProfile.credentialSource === "environment" ? "环境变量" : "系统钥匙串"} · ${savedProfile.credentialConfigured ? `凭据已配置（${savedProfile.credentialTail ?? "不回显"}）` : "凭据不可用"}`
							: "新配置，尚未保存"}
						{savedProfile?.credentialStatusMessage ? ` · ${savedProfile.credentialStatusMessage}` : ""}
					</p>
					{draft.hasSyncDevice && !savedProfile && profile.credentialSource === "system_credential_store" && (
						<label className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={editor.localOnly}
								onChange={(e) => editor.setLocalOnly(e.target.checked)}
							/>
							仅保存在本机，不共享此档案
						</label>
					)}
					<p className="break-all text-text-secondary" data-provider-identity="">
						{profile.displayName}
						{profile.providerProtocol === "openai_compatible" ? ` · ${profile.baseUrl || "未设置 Base URL"}` : ""}
					</p>
					<p className="break-all text-xs text-text-secondary" data-provider-id-line="">
						ID：{profile.modelProviderId}
					</p>
					{/* ID 输入框在默认折叠的高级设置里：不合规时必须在主区说明原因，保存按钮才不会无声变灰。 */}
					{modelProviderIdProblem && (
						<div className="flex flex-wrap items-center gap-2" data-provider-id-problem="">
							<p role="alert" className="text-status-red">
								ID {modelProviderIdProblem}；
								{normalizedModelProviderIdSuggestion
									? "可一键修正，或在「高级连接设置」中修改"
									: "请在「高级连接设置」中修改"}
							</p>
							{normalizedModelProviderIdSuggestion && (
								<Button
									size="sm"
									onClick={() =>
										setProfile({ ...profile, modelProviderId: normalizedModelProviderIdSuggestion })
									}
								>
									改为 {normalizedModelProviderIdSuggestion}
								</Button>
							)}
						</div>
					)}
					{trimmedApiKey && <p className="text-text-secondary">新密钥待保存</p>}
					{editor.deleteSavedCredential && <p className="text-text-secondary">密钥将在保存后删除</p>}
					<label className="block">
						显示名称
						<input
							className={inputClassName}
							value={profile.displayName}
							onChange={(event) => setProfile({ ...profile, displayName: event.target.value })}
						/>
					</label>
					{category === "speech" ? (
						<label className="block" htmlFor={`${providerEditorId}-protocol`}>
							服务类型
							<NativeSelect
								id={`${providerEditorId}-protocol`}
								value={profile.providerProtocol}
								onChange={(event) =>
									setProfile({
										...profile,
										providerProtocol: event.target.value as NotificationProviderProfile["providerProtocol"],
									})
								}
							>
								<option value="deepinfra">DeepInfra TTS</option>
								<option value="alibaba">阿里百炼 TTS</option>
							</NativeSelect>
						</label>
					) : null}
					{category === "speech" && (
						<details>
							<summary className="cursor-pointer text-text-secondary">高级连接设置</summary>
							{providerIdEditor}
						</details>
					)}
					<PurposeBindingProblemAlerts
						problems={draft.purposeBindingProblems.filter(
							(problem) => problem.modelProviderId === profile.modelProviderId,
						)}
					/>
					<label className="block" htmlFor={`${providerEditorId}-credential-source`}>
						凭据来源
						<NativeSelect
							id={`${providerEditorId}-credential-source`}
							value={profile.credentialSource}
							onChange={(event) => {
								setProfile({
									...profile,
									credentialSource: event.target.value as NotificationProviderProfile["credentialSource"],
								});
								setApiKey("");
							}}
						>
							<option value="environment">环境变量</option>
							<option value="system_credential_store">设置页保存至系统钥匙串</option>
						</NativeSelect>
					</label>
					{profile.credentialSource === "environment" ? (
						<>
							<p className="break-all text-text-secondary">{environmentVariableName} · 修改后需重启运行时</p>
							{savedProfile?.credentialSource === "environment" && (
								<p className="break-all text-text-secondary" data-provider-environment-credential="">
									{savedProfile.credentialStatusMessage ??
										(savedProfile.credentialConfigured
											? `已加载 ${savedProfile.credentialTail ?? "••••"}`
											: "未设置环境变量")}
								</p>
							)}
						</>
					) : savedKeychainCredential && !editor.isReplacingKey ? (
						<div className="flex flex-wrap items-center gap-2" data-provider-saved-credential="">
							<span className="text-text-secondary">
								{savedKeychainCredential.credentialTail
									? `已存 ${savedKeychainCredential.credentialTail} · ${formatCredentialUpdatedAt(savedKeychainCredential.credentialUpdatedAt)}`
									: "已存 key · 钥匙串已锁定或不可读"}
							</span>
							<Button size="sm" disabled={editor.deleteSavedCredential} onClick={editor.startReplacingKey}>
								替换 Key
							</Button>
						</div>
					) : (
						<>
							<label className="block">
								API Key（{savedKeychainCredential ? "将覆写已存 Key" : "留空保留"}，保存后不回显）
								<input
									type="password"
									autoComplete="new-password"
									className={inputClassName}
									value={apiKey}
									onChange={(event) => setApiKey(event.target.value)}
								/>
							</label>
							{editor.isReplacingKey && (
								<Button size="sm" onClick={editor.cancelReplacingKey}>
									取消替换
								</Button>
							)}
						</>
					)}
					{apiKeyMismatch && (
						<p role="alert" className="text-status-gold" data-provider-key-prefix-warning="">
							{apiKeyMismatch.message}
						</p>
					)}
					{baseUrlChangeWarning && (
						<p role="alert" className="text-status-gold" data-provider-base-url-warning="">
							{baseUrlChangeWarning}
						</p>
					)}
					{retainedKeychainCredentialAfterSourceSwitch && (
						<p role="alert" className="text-status-gold">
							钥匙串中仍保留切换来源前的旧 key；保存新 key 会覆写它
						</p>
					)}
					{profile.providerProtocol === "openai_compatible" && (
						<>
							<label className="block">
								默认文本模型
								<input
									className={inputClassName}
									value={profile.defaultModelId ?? ""}
									list={preset ? `${providerEditorId}-default-models` : undefined}
									onChange={(event) => setProfile({ ...profile, defaultModelId: event.target.value })}
								/>
							</label>
							{preset && (
								<datalist id={`${providerEditorId}-default-models`}>
									{preset.models.map((model) => (
										<option key={model.id} value={model.id}>
											{model.name}
										</option>
									))}
								</datalist>
							)}
							<details open={!preset}>
								<summary className="cursor-pointer text-text-secondary">高级连接设置</summary>
								{providerIdEditor}
								<label className="mt-2 block">
									Base URL
									<input
										className={inputClassName}
										value={profile.baseUrl ?? ""}
										onChange={(event) => setProfile({ ...profile, baseUrl: event.target.value })}
									/>
								</label>
								<label className="mt-2 block" htmlFor={`${providerEditorId}-image-input`}>
									图片输入
									<NativeSelect
										value={
											profile.supportsImageInput === undefined ? "auto" : String(profile.supportsImageInput)
										}
										onChange={(event) =>
											setProfile({
												...profile,
												supportsImageInput:
													event.target.value === "auto" ? undefined : event.target.value === "true",
											})
										}
									>
										<option value="auto">根据所用模型判断</option>
										<option value="true">支持图片</option>
										<option value="false">仅支持文本</option>
									</NativeSelect>
								</label>
							</details>
						</>
					)}
					{profile.providerProtocol === "alibaba" && (
						<>
							<label className="block" htmlFor={`${providerEditorId}-region`}>
								凭据地域
								<NativeSelect
									id={`${providerEditorId}-region`}
									value={profile.alibabaRegion}
									onChange={(event) =>
										setProfile({ ...profile, alibabaRegion: event.target.value as "beijing" | "singapore" })
									}
								>
									<option value="beijing">北京</option>
									<option value="singapore">新加坡（仅 Qwen3）</option>
								</NativeSelect>
							</label>
							<label className="block">
								Workspace ID（可选）
								<input
									className={inputClassName}
									value={profile.alibabaWorkspaceId ?? ""}
									onChange={(event) =>
										setProfile({ ...profile, alibabaWorkspaceId: event.target.value || undefined })
									}
								/>
							</label>
						</>
					)}
					{profile.credentialSource === "system_credential_store" && savedProfile && (
						<Button variant="default" onClick={editor.toggleCredentialDeletion}>
							{editor.deleteSavedCredential ? "撤销删除密钥" : "删除已保存密钥（待保存）"}
						</Button>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="primary"
							disabled={runBusy || Boolean(modelProviderIdProblem) || (Boolean(savedProfile) && !editor.changed)}
							onClick={() => void editor.saveSingle()}
						>
							保存此 Provider
						</Button>
						{category === "language_model" ? (
							<>
								<Button
									disabled={runBusy || editor.changed || !savedProfile || Boolean(connectionTestBlocker)}
									title={editor.changed ? "当前档案有未保存改动，请先保存" : undefined}
									onClick={() => void editor.testSingle()}
								>
									测试连接
								</Button>
								{connectionTestBlocker ? (
									<span className="text-status-gold" data-provider-test-model="">
										{connectionTestBlocker}
									</span>
								) : connectionTestModel ? (
									<span className="break-all text-text-secondary" data-provider-test-model="">
										将测试：{connectionTestModel.modelId}（来源：
										{connectionTestModel.source === "requested"
											? "本机覆盖"
											: connectionTestModel.source === "purpose_route"
												? "用途路由"
												: "默认模型"}
										）
									</span>
								) : null}
							</>
						) : (
							<span className="text-text-secondary">语音档案请用下方「试听」验证</span>
						)}
					</div>
					{runStateDescription && (
						<p
							role="status"
							aria-live="polite"
							data-provider-run-state={editor.runState.status}
							className={cn(
								"break-all rounded border px-2 py-1",
								runStateDescription.tone === "ok" && "border-status-green/30 text-status-green",
								runStateDescription.tone === "error" && "border-status-red/30 text-status-red",
								runStateDescription.tone === "neutral" && "border-border text-text-secondary",
							)}
						>
							{runStateDescription.text}
						</p>
					)}
				</>
			)}
		</fieldset>
	);
}

function ProviderCredentialOverwriteConfirmationDialog({ draft }: { draft: NotificationSettingsDraft }) {
	const targets = draft.overwriteConfirmation?.targets ?? [];
	return (
		<AlertDialog
			open={draft.overwriteConfirmation !== null}
			onOpenChange={(open) => {
				if (!open) draft.resolveOverwriteConfirmation(false);
			}}
		>
			<AlertDialogHeader>
				<AlertDialogTitle>覆写已保存的 API Key？</AlertDialogTitle>
			</AlertDialogHeader>
			<AlertDialogBody>
				<AlertDialogDescription>请核对目标档案。确认后旧 Key 会从系统钥匙串删除，无法恢复。</AlertDialogDescription>
				{targets.map((target) => (
					<dl
						key={target.draftKey}
						className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded border border-border p-2"
						data-provider-overwrite-target={target.modelProviderId}
					>
						<dt>显示名</dt>
						<dd className="break-all text-text-primary">{target.displayName}</dd>
						<dt>Provider ID</dt>
						<dd className="break-all text-text-primary">{target.modelProviderId}</dd>
						<dt>Base URL</dt>
						<dd className="break-all text-text-primary">{target.baseUrl ?? "未设置"}</dd>
						<dt>Key</dt>
						<dd className="text-text-primary">
							{target.previousTail ??
								(target.previousTailUnavailableReason === "retained_after_source_switch"
									? "钥匙串中保留的旧 key（无法显示尾号）"
									: "已存 key（钥匙串不可读，无法显示尾号）")}{" "}
							→ {target.nextTail}
						</dd>
						{target.mismatchMessage && (
							<dd role="alert" className="col-span-2 text-status-gold">
								{target.mismatchMessage}
							</dd>
						)}
					</dl>
				))}
			</AlertDialogBody>
			<AlertDialogFooter>
				<AlertDialogCancel asChild>
					<Button onClick={() => draft.resolveOverwriteConfirmation(false)}>取消</Button>
				</AlertDialogCancel>
				<AlertDialogAction asChild>
					<Button variant="danger" onClick={() => draft.resolveOverwriteConfirmation(true)}>
						确认覆写并保存
					</Button>
				</AlertDialogAction>
			</AlertDialogFooter>
		</AlertDialog>
	);
}

function PurposeBindingProblemAlerts({ problems }: { problems: NotificationIntelligencePurposeBindingProblem[] }) {
	return problems.map((problem) => (
		<p
			key={`${problem.purposeBindingKey}-${problem.modelProviderId}-${problem.problemKind}`}
			role="alert"
			className="text-status-orange"
		>
			{describeNotificationIntelligencePurposeBindingProblem(problem)}
		</p>
	));
}
export function NotificationIntelligenceSettingsSection({
	draft,
	disabled,
}: {
	draft: ReturnType<typeof useNotificationIntelligenceSettingsDraft>;
	disabled: boolean;
}) {
	const { settings, setSettings, providers, browserVoiceUri, setBrowserVoiceUri, purposeBindingProblems } = draft;
	const providerCategoryId = useId();
	const [providerCategory, setProviderCategory] = useState<"language_model" | "speech">("language_model");
	const [selectedProviderByCategory, setSelectedProviderByCategory] = useState<
		Partial<Record<typeof providerCategory, number>>
	>({});
	const [notice, setNotice] = useState("");
	const [busy, setBusy] = useState(false);
	const [voices, setVoices] = useState<SpeechSynthesisVoice[]>([]);
	const [models, setModels] = useState<
		Awaited<ReturnType<ReturnType<typeof notificationIntelligenceClient>["speechModels"]["query"]>>[number][]
	>([]);
	useEffect(() => {
		void notificationIntelligenceClient()
			.speechModels.query()
			.then((value) => setModels([...value]))
			.catch(() => setNotice("无法读取模型目录"));
		if (!("speechSynthesis" in window)) return;
		const updateVoices = () => setVoices(window.speechSynthesis.getVoices());
		updateVoices();
		window.speechSynthesis.addEventListener("voiceschanged", updateVoices);
		return () => window.speechSynthesis.removeEventListener("voiceschanged", updateVoices);
	}, []);
	async function run(operation: () => Promise<void>) {
		setBusy(true);
		setNotice("");
		try {
			await operation();
			setNotice("试听结束");
		} catch (error) {
			setNotice(error instanceof Error ? error.message : "操作失败");
		} finally {
			setBusy(false);
		}
	}
	if (!settings)
		return (
			<p className="text-sm text-text-secondary" role="status">
				{draft.loadError || notice || "正在读取 AI 与语音设置…"}
			</p>
		);
	const selectedModel = models.find((model) => model.modelId === settings.notificationSpeechBinding?.modelId);
	function patch(value: Partial<NotificationIntelligenceSettings>) {
		setSettings((current) => (current ? { ...current, ...value } : current));
	}
	return (
		<section
			aria-label="AI 与播报"
			data-verification-anchor="auxiliary-ai-settings"
			className="mb-4 space-y-5 text-sm"
		>
			<h3 className="font-semibold">AI 与播报</h3>
			{draft.revision && (
				<ProviderSyncSettings
					profiles={draft.savedProviders}
					revision={draft.revision}
					onPaired={draft.setHasSyncDevice}
					dirty={draft.hasUnsavedChanges || draft.isAnyProviderSaving}
					refresh={draft.refresh}
					disabled={busy || disabled}
				/>
			)}
			<p className="text-text-secondary">
				Provider 可单独保存并测试。共享首选空缺时会自动选用本次配置完整的语言模型，手动清空后除外。其余设置由底部
				Save 保存，Cancel 放弃未保存的修改。密钥只显示尾号，凭据来源不会自动切换。
			</p>

			<fieldset disabled={busy || disabled} className="space-y-4 rounded-lg border border-border bg-surface-0 p-4">
				<legend className="px-1 text-base font-semibold">Provider 与凭据</legend>
				<label className="block" htmlFor={providerCategoryId}>
					Provider 类型
					<NativeSelect
						id={providerCategoryId}
						aria-label="Provider 类型"
						value={providerCategory}
						onChange={(event) =>
							setProviderCategory(event.target.value === "speech" ? "speech" : "language_model")
						}
					>
						<option value="language_model">语言模型</option>
						<option value="speech">语音合成</option>
					</NativeSelect>
				</label>
				<NotificationProviderCredentialsEditor
					key={providerCategory}
					draft={draft}
					category={providerCategory}
					disabled={busy || disabled}
					selectedProviderIndex={selectedProviderByCategory[providerCategory]}
					setSelectedProviderIndex={(index) =>
						setSelectedProviderByCategory((current) => ({ ...current, [providerCategory]: index }))
					}
				/>
			</fieldset>
			<ProviderCredentialOverwriteConfirmationDialog draft={draft} />
			<AuxiliaryAiPurposeSettings draft={draft} disabled={busy || disabled} />
			<fieldset disabled={busy || disabled} className="space-y-4 rounded-lg border border-border bg-surface-0 p-4">
				<legend className="px-1 text-base font-semibold">通知摘要</legend>
				<label className="block" htmlFor="notification-intelligence-selection-5">
					摘要与播报语言
					<NativeSelect
						id="notification-intelligence-selection-5"
						disabled={busy || disabled}
						value={settings.summaryLanguage}
						onChange={(event) =>
							patch({ summaryLanguage: event.target.value as "zh-CN" | "en-US", speechVoice: "" })
						}
					>
						<option value="zh-CN">中文</option>
						<option value="en-US">English</option>
					</NativeSelect>
				</label>
				<label className="flex items-center gap-2">
					<input
						type="checkbox"
						checked={settings.assessmentEnabled}
						onChange={(event) => patch({ assessmentEnabled: event.target.checked })}
					/>
					启用 AI 完成判断与摘要（会发送相关任务证据并产生 API 费用）
				</label>

				<label className="block">
					延期兜底（分钟）
					<input
						type="number"
						min={1}
						max={60}
						className={inputClassName}
						value={settings.fallbackAfterMinutes}
						onChange={(event) => patch({ fallbackAfterMinutes: Number(event.target.value) })}
					/>
				</label>
			</fieldset>
			<fieldset disabled={busy || disabled} className="space-y-4 rounded-lg border border-border bg-surface-0 p-4">
				<legend className="px-1 text-base font-semibold">语音合成 TTS</legend>
				<p className="text-text-secondary">
					将通知摘要朗读为音频。浏览器系统语音无需 API Key；第三方语音使用独立的 TTS Provider 配置。
				</p>

				{settings.speechMode === "summary" && (
					<>
						<h4 className="border-t border-border pt-4 font-medium">播报设置</h4>
						<label className="block" htmlFor="notification-intelligence-selection-7">
							语音来源
							<NativeSelect
								id="notification-intelligence-selection-7"
								value={settings.speechProvider}
								onChange={(event) =>
									patch({
										speechProvider: event.target.value as NotificationIntelligenceSettings["speechProvider"],
										notificationSpeechBinding:
											event.target.value === "browser" ||
											providers.some(
												(p) =>
													p.modelProviderId === settings.notificationSpeechBinding?.modelProviderId &&
													p.providerProtocol === event.target.value,
											)
												? settings.notificationSpeechBinding
												: null,
										speechVoice: "",
										speechStyleInstruction: "",
										speechSpeed: 1,
										speechPitch: 1,
									})
								}
							>
								<option value="browser">浏览器系统语音</option>
								<option value="deepinfra">DeepInfra · BYOK</option>
								<option value="alibaba">阿里百炼 · BYOK</option>
							</NativeSelect>
						</label>
						{settings.speechProvider === "browser" ? (
							<label className="block" htmlFor="notification-intelligence-selection-8">
								本设备音色
								<NativeSelect
									id="notification-intelligence-selection-8"
									value={browserVoiceUri}
									onChange={(event) => {
										setBrowserVoiceUri(event.target.value);
									}}
								>
									<option value="">按语言自动选择</option>
									{voices
										.filter((voice) =>
											voice.lang.toLowerCase().startsWith(settings.summaryLanguage.slice(0, 2)),
										)
										.map((voice) => (
											<option key={voice.voiceURI} value={voice.voiceURI}>
												{voice.name}
												{voice.localService ? " · 本机" : " · 网络"}
											</option>
										))}
								</NativeSelect>
							</label>
						) : (
							<>
								<label className="block" htmlFor="notification-intelligence-selection-9">
									TTS provider 凭据
									<NativeSelect
										id="notification-intelligence-selection-9"
										value={settings.notificationSpeechBinding?.modelProviderId ?? ""}
										onChange={(event) =>
											patch({
												notificationSpeechBinding: {
													modelProviderId: event.target.value,
													modelId: settings.notificationSpeechBinding?.modelId ?? "",
												},
											})
										}
									>
										<option value="">请选择</option>
										{providers
											.filter((candidate) => candidate.providerProtocol === settings.speechProvider)
											.map((candidate) => (
												<option key={candidate.modelProviderId} value={candidate.modelProviderId}>
													{candidate.displayName} · {candidate.alibabaRegion}
												</option>
											))}
										{settings.notificationSpeechBinding?.modelProviderId &&
											!providers.some(
												(candidate) =>
													candidate.providerProtocol === settings.speechProvider &&
													candidate.modelProviderId ===
														settings.notificationSpeechBinding?.modelProviderId,
											) && (
												<option value={settings.notificationSpeechBinding.modelProviderId}>
													{settings.notificationSpeechBinding.modelProviderId}（已失效）
												</option>
											)}
									</NativeSelect>
								</label>
								<PurposeBindingProblemAlerts
									problems={purposeBindingProblems.filter(
										(problem) => problem.purposeBindingKey === "notificationSpeechBinding",
									)}
								/>
								<label className="block" htmlFor="notification-intelligence-selection-10">
									TTS 模型
									<NativeSelect
										id="notification-intelligence-selection-10"
										value={settings.notificationSpeechBinding?.modelId ?? ""}
										onChange={(event) =>
											patch({
												notificationSpeechBinding: {
													modelProviderId: settings.notificationSpeechBinding?.modelProviderId ?? "",
													modelId: event.target.value,
												},
												speechVoice: "",
												speechStyleInstruction: "",
												speechSpeed: 1,
												speechPitch: 1,
											})
										}
									>
										<option value="">请选择</option>
										{models
											.filter((model) => model.provider === settings.speechProvider)
											.map((model) => (
												<option key={model.modelId} value={model.modelId}>
													{model.modelId}
													{model.isRecommendedForCodingAgentNotificationSpeech ? "（推荐）" : ""}
												</option>
											))}
									</NativeSelect>
								</label>
								<label className="block" htmlFor="notification-intelligence-selection-11">
									音色
									<NativeSelect
										id="notification-intelligence-selection-11"
										value={settings.speechVoice}
										onChange={(event) => patch({ speechVoice: event.target.value })}
									>
										<option value="">请选择</option>
										{selectedModel?.voices
											.filter(
												(voice) =>
													settings.speechProvider !== "deepinfra" ||
													voice.startsWith("z") === (settings.summaryLanguage === "zh-CN"),
											)
											.map((voice) => (
												<option key={voice} value={voice}>
													{voice}
												</option>
											))}
									</NativeSelect>
								</label>
							</>
						)}
						{(settings.speechProvider === "browser" || selectedModel?.speed) && (
							<label className="block">
								语速
								<input
									className={inputClassName}
									type="number"
									step={0.1}
									min={settings.speechProvider === "alibaba" ? 0.5 : 0.25}
									max={settings.speechProvider === "alibaba" ? 2 : 4}
									value={settings.speechSpeed}
									onChange={(event) => patch({ speechSpeed: Number(event.target.value) })}
								/>
							</label>
						)}
						{(settings.speechProvider === "browser" || selectedModel?.pitch) && (
							<label className="block">
								音调
								<input
									className={inputClassName}
									type="number"
									step={0.1}
									min={0.5}
									max={2}
									value={settings.speechPitch}
									onChange={(event) => patch({ speechPitch: Number(event.target.value) })}
								/>
							</label>
						)}
						<label className="block">
							音量
							<input
								className={inputClassName}
								type="number"
								step={0.1}
								min={0}
								max={1}
								value={settings.speechVolume}
								onChange={(event) => patch({ speechVolume: Number(event.target.value) })}
							/>
						</label>
						{selectedModel?.instructions && (
							<label className="block">
								风格指令
								<input
									className={inputClassName}
									value={settings.speechStyleInstruction}
									onChange={(event) => patch({ speechStyleInstruction: event.target.value })}
									placeholder="例如：语气平静，清晰简短"
								/>
							</label>
						)}
						<p className="text-text-secondary">
							第三方只接收播报文本；生成音频永久留档。浏览器语音不导出音频。页面关闭或被冻结时不能保证播放。
						</p>
					</>
				)}
				{draft.hasUnsavedChanges && (
					<p className="text-text-secondary">有未保存的修改；请先点击底部 Save，再打开设置试听。</p>
				)}
				<div className="flex gap-2">
					{settings.speechMode === "summary" && (
						<Button
							variant="default"
							disabled={draft.hasUnsavedChanges}
							onClick={() =>
								void run(async () => {
									await playNotificationSummarySpeech({
										settings,
										text:
											settings.summaryLanguage === "zh-CN"
												? "这是一条通知语音试听。"
												: "This is a notification voice preview.",
										// 浏览器系统语音试听也按「先导 → 停顿 → 正文」播放；第三方 TTS 的试听脚本由服务端组装。
										announcementScript:
											settings.summaryLanguage === "zh-CN"
												? {
														leadInText: "项目 示例项目，任务：语音试听。",
														bodyText: "这是一条通知语音试听，先导和正文之间会停顿一下。",
													}
												: {
														leadInText: "Project demo project, task: voice preview.",
														bodyText:
															"This is a notification voice preview, with a short pause after the lead-in.",
													},
										preview: true,
									});
								})
							}
						>
							试听已保存设置{settings.speechProvider !== "browser" ? "（产生 API 费用）" : ""}
						</Button>
					)}
				</div>
			</fieldset>
			{notice && (
				<p role="status" className="text-text-secondary">
					{notice}
				</p>
			)}
		</section>
	);
}
