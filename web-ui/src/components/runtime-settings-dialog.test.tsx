import type { ReactNode } from "react";
import { act, createContext, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeSettingsDialog } from "@/components/runtime-settings-dialog";
import type { AgentSessionPtyHostDiagnostics, RuntimeConfigResponse } from "@/runtime/types";
import { USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET } from "@/runtime/user-interface-preferences-shared-across-browser-origins-store";

/*
 * Radix Select depends on pointer-capture APIs that jsdom lacks.
 * Replace it with a minimal native <select> so the theme-picker tests
 * can exercise onValueChange without fighting jsdom limitations.
 */
const RadixSelectCtx = createContext<{
	value: string;
	onValueChange: (v: string) => void;
}>({ value: "", onValueChange: () => {} });

vi.mock("@radix-ui/react-select", () => ({
	Root: ({
		value,
		onValueChange,
		children,
	}: {
		value: string;
		onValueChange: (v: string) => void;
		children: ReactNode;
	}) => {
		const open = false;
		return (
			<RadixSelectCtx.Provider value={{ value, onValueChange }}>
				<div data-radix-select-root="" data-state={open ? "open" : "closed"} data-open-setter={String(open)}>
					{typeof children === "function" ? null : children}
				</div>
			</RadixSelectCtx.Provider>
		);
	},
	Trigger: ({ children, ...props }: { children: ReactNode; "aria-label"?: string }) => {
		return (
			<button type="button" {...props} data-radix-select-trigger="">
				{children}
			</button>
		);
	},
	Value: ({ placeholder }: { placeholder?: string }) => {
		const ctx = useContext(RadixSelectCtx);
		return <span>{ctx.value || placeholder}</span>;
	},
	Icon: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	Portal: ({ children }: { children: ReactNode }) => <>{children}</>,
	Content: ({ children }: { children: ReactNode }) => <div data-radix-select-content="">{children}</div>,
	ScrollUpButton: () => null,
	ScrollDownButton: () => null,
	Viewport: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Group: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Label: ({ children }: { children: ReactNode }) => <div>{children}</div>,
	Separator: () => <hr />,
	Item: ({ value, children, ...rest }: { value: string; children: ReactNode }) => {
		const ctx = useContext(RadixSelectCtx);
		return (
			<button
				type="button"
				role="option"
				aria-label={value}
				data-radix-select-item=""
				onClick={() => ctx.onValueChange(value)}
				{...rest}
			>
				{children}
			</button>
		);
	},
	ItemText: ({ children }: { children: ReactNode }) => <span>{children}</span>,
	ItemIndicator: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

const notificationSettingsMocks = vi.hoisted(() => ({
	getSettings: vi.fn(),
	saveProvider: vi.fn(),
	saveSettings: vi.fn(),
	testProvider: vi.fn(),
	previewSpeech: vi.fn(),
}));
vi.mock("@/runtime/notification-intelligence-query", () => ({
	notificationIntelligenceClient: () => ({
		getSettings: { query: notificationSettingsMocks.getSettings },
		saveProvider: { mutate: notificationSettingsMocks.saveProvider },
		saveSettings: { mutate: notificationSettingsMocks.saveSettings },
		testProvider: { mutate: notificationSettingsMocks.testProvider },
		speechModels: { query: async () => [] },
	}),
}));
vi.mock("@/utils/notification-summary-speech", () => ({
	playNotificationSummarySpeech: notificationSettingsMocks.previewSpeech,
}));
const savedNotificationSettings = {
	assessmentEnabled: false,
	summaryLanguage: "zh-CN",
	fallbackAfterMinutes: 10,
	taskNameSuggestionBinding: null,
	notificationAssessmentBinding: null,
	notificationSpeechBinding: { modelProviderId: "saved-tts", modelId: "hexgrad/Kokoro-82M" },
	speechMode: "summary",
	speechProvider: "deepinfra",
	speechVoice: "af_heart",
	speechSpeed: 1,
	speechPitch: 1,
	speechVolume: 1,
	speechStyleInstruction: "",
};
const savedNotificationProviders = [
	{
		modelProviderId: "saved-text",
		displayName: "文本服务",
		providerProtocol: "openai_compatible",
		credentialSource: "environment",
		alibabaRegion: "beijing",
		credentialConfigured: true,
		credentialStatusMessage: null,
	},
	{
		modelProviderId: "saved-tts",
		displayName: "我的语音服务",
		providerProtocol: "deepinfra",
		credentialSource: "system_credential_store",
		alibabaRegion: "beijing",
		credentialConfigured: true,
		credentialStatusMessage: null,
	},
];

// 钥匙串文本档案：只带脱敏尾号，测试里出现的 key 一律是假值。
const keychainTextProvider = {
	modelProviderId: "keychain-text",
	displayName: "钥匙串文本",
	providerProtocol: "openai_compatible",
	adapterId: "openai_compatible",
	credentialSource: "system_credential_store",
	alibabaRegion: "beijing",
	baseUrl: "https://api.deepseek.com/v1",
	defaultModelId: "text-model",
	credentialConfigured: true,
	credentialStatusMessage: null,
	credentialTail: "…a1b2",
	credentialUpdatedAt: "2026-12-01T00:00:00.000Z",
	credentialEnvironmentVariableName: null,
};
const sharedRoutePreferringKeychainText = {
	sharedRoute: {
		preferred: { modelProviderId: "keychain-text", modelId: null, reasoning: "kanban_default" },
		fallback: null,
	},
	purposeRoutes: {},
	systemPrompts: {},
};
const successfulConnectionTest = {
	ok: true,
	httpStatusCode: 200,
	testedModelId: "text-model",
	resolvedModelId: "text-model",
	elapsedMs: 42,
	message: "连接正常（HTTP 200）",
	testedAt: "2026-12-15T00:00:00.000Z",
};

const ptyHostDiagnosticsMock = vi.hoisted(() => ({ data: null as AgentSessionPtyHostDiagnostics | null }));
vi.mock("@/hooks/use-agent-session-pty-host-diagnostics", () => ({
	useAgentSessionPtyHostDiagnostics: () => ({ data: ptyHostDiagnosticsMock.data, isError: false }),
}));

const resetLayoutCustomizationsMock = vi.hoisted(() => vi.fn());
const useRuntimeConfigSaveMock = vi.hoisted(() => vi.fn(async () => true));
const clineSetupSectionOnSavedRef = vi.hoisted(() => ({
	onSaved: null as null | (() => void),
}));

vi.mock("@runtime-agent-catalog", () => ({
	getRuntimeAgentCatalogEntry: vi.fn((agentId: string) => ({
		id: agentId,
		installUrl: null,
		baseArgs: [],
		autonomousArgs: [],
	})),
	getRuntimeAgentSessionTransport: vi.fn((agentId: string) =>
		agentId === "cline" ? "in_process_cline_sdk" : "pty_terminal",
	),
	getRuntimeLaunchSupportedAgentCatalog: vi.fn(() => [
		{ id: "cline", label: "Cline", binary: "cline" },
		{ id: "claude", label: "Claude Code", binary: "claude" },
	]),
}));

vi.mock("@/components/shared/cline-setup-section", () => ({
	ClineSetupSection: ({ onSaved }: { onSaved?: () => void }) => {
		clineSetupSectionOnSavedRef.onSaved = onSaved ?? null;
		return null;
	},
}));

vi.mock("@/hooks/use-runtime-settings-cline-controller", () => ({
	useRuntimeSettingsClineController: () => ({
		currentProviderSettings: {
			providerId: "anthropic",
			modelId: "claude-3-7-sonnet",
			baseUrl: null,
			reasoningEffort: null,
			apiKeyConfigured: true,
			oauthProvider: null,
			oauthAccessTokenConfigured: false,
			oauthRefreshTokenConfigured: false,
			oauthAccountId: null,
			oauthExpiresAt: null,
		},
		hasUnsavedChanges: false,
		providerId: "anthropic",
		saveProviderSettings: vi.fn(async () => ({ ok: true })),
	}),
}));

vi.mock("@/hooks/use-runtime-settings-cline-mcp-controller", () => ({
	useRuntimeSettingsClineMcpController: () => ({
		hasUnsavedChanges: false,
		saveMcpSettings: vi.fn(async () => ({ ok: true })),
	}),
}));

vi.mock("@/resize/layout-customizations", () => ({
	useLayoutCustomizations: () => ({
		layoutResetNonce: 0,
		resetLayoutCustomizations: resetLayoutCustomizationsMock,
	}),
}));

vi.mock("@/runtime/use-runtime-config", () => ({
	useRuntimeConfig: (_open: boolean, _workspaceId: string | null, initialConfig?: RuntimeConfigResponse | null) => ({
		config: initialConfig ?? null,
		isLoading: false,
		isSaving: false,
		refresh: vi.fn(),
		save: useRuntimeConfigSaveMock,
	}),
}));

vi.mock("@/runtime/runtime-config-query", () => ({
	openFileOnHost: vi.fn(async () => undefined),
}));

vi.mock("@/runtime/subscription-quota-query", () => ({
	fetchGatedSubscriptionQuotaForecast: vi.fn(async () => ({
		generatedAtEpochMs: 1,
		mode: "gated",
		anySurfaced: false,
		highestVisibilityState: "unavailable",
		accounts: [],
	})),
	fetchSubscriptionQuotaDiagnosticsSnapshot: vi.fn(async () => ({
		generatedAtEpochMs: 1,
		mode: "diagnostics",
		anySurfaced: false,
		highestVisibilityState: "unavailable",
		accounts: [],
	})),
	refreshSubscriptionQuotaNow: vi.fn(async () => ({
		generatedAtEpochMs: 1,
		mode: "gated",
		anySurfaced: false,
		highestVisibilityState: "unavailable",
		accounts: [],
	})),
	fetchSubscriptionQuotaSettings: vi.fn(async () => ({
		enabled: true,
		defaultKOn: 1.75,
		hysteresisExitDelta: 0.2,
		minRemainingTopRatio: 0.05,
		providerOverrides: {},
	})),
	saveSubscriptionQuotaSettings: vi.fn(async (settings) => settings),
	listSubscriptionQuotaNotificationChannels: vi.fn(async () => []),
	saveSubscriptionQuotaNotificationChannel: vi.fn(async () => ({})),
	deleteSubscriptionQuotaNotificationChannel: vi.fn(async () => ({ deleted: true })),
	testSubscriptionQuotaNotificationChannel: vi.fn(async () => ({ ok: true, error: null })),
}));

vi.mock("@/utils/notification-permission", () => ({
	getBrowserNotificationPermission: () => "unsupported",
	requestBrowserNotificationPermission: vi.fn(async () => "unsupported"),
}));

function findButtonByText(container: ParentNode, text: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find((button) => button.textContent?.trim() === text) ??
		null) as HTMLButtonElement | null;
}

function findButtonByAriaLabel(container: ParentNode, ariaLabel: string): HTMLButtonElement | null {
	return (Array.from(container.querySelectorAll("button")).find(
		(button) => button.getAttribute("aria-label") === ariaLabel,
	) ?? null) as HTMLButtonElement | null;
}

const savedClineOauthConfig = {
	selectedAgentId: "cline",
	selectedShortcutLabel: null,
	agentAutonomousModeEnabled: true,
	newTaskStartInPlanModeByDefault: true,
	userInterfacePreferencesSharedAcrossBrowserOrigins:
		USER_INTERFACE_PREFERENCES_SHARED_ACROSS_BROWSER_ORIGINS_WITH_NOTHING_SET,
	readyForReviewNotificationsEnabled: false,
	notificationSoundEnabled: false,
	autoContinueOnConnectionDropEnabled: false,
	programmaticDeliveryMayAutoStashAbsentHumanInputBoxEnabled: false,
	effectiveCommand: "cline",
	detectedCommands: [],
	shortcuts: [],
	commitPromptTemplate: "",
	openPrPromptTemplate: "",
	commitPromptTemplateDefault: "",
	openPrPromptTemplateDefault: "",
	globalConfigPath: null,
	projectConfigPath: null,
	agents: [
		{
			id: "cline",
			label: "Cline",
			binary: "cline",
			command: "cline",
			installed: true,
		},
		{
			id: "claude",
			label: "Claude Code",
			binary: "claude",
			command: "claude",
			installed: true,
		},
	],
} as unknown as RuntimeConfigResponse;

const exampleLanguageKey = "test-language-only";
const exampleSpeechKey = "test-speech-only";
const exampleReplacementKey = "test-only-replacement";
const exampleOtherProviderKey = "sk-ant-zz99";

describe("RuntimeSettingsDialog", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		for (const mock of Object.values(notificationSettingsMocks)) mock.mockReset();
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: savedNotificationSettings,
			providers: savedNotificationProviders,
		});
		// 默认回包：回显保存的档案并只带脱敏尾号（与后端契约一致）。
		notificationSettingsMocks.saveProvider.mockImplementation(
			async ({ profile, apiKey }: { profile: Record<string, unknown>; apiKey?: string }) => ({
				ok: true,
				provider: {
					credentialStatusMessage: null,
					credentialUpdatedAt: null,
					credentialEnvironmentVariableName: null,
					...profile,
					credentialConfigured: true,
					credentialStored: Boolean(apiKey),
					credentialTail: apiKey ? `…${apiKey.slice(-4)}` : null,
				},
			}),
		);
		notificationSettingsMocks.saveSettings.mockResolvedValue({ ok: true });
		resetLayoutCustomizationsMock.mockReset();
		ptyHostDiagnosticsMock.data = null;
		useRuntimeConfigSaveMock.mockClear();
		useRuntimeConfigSaveMock.mockResolvedValue(true);
		clineSetupSectionOnSavedRef.onSaved = null;
		window.localStorage.clear();
		document.documentElement.removeAttribute("data-theme");
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => {
			root.unmount();
		});
		container.remove();
		document.body.innerHTML = "";
		window.localStorage.clear();
		document.documentElement.removeAttribute("data-theme");
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	async function renderSettings(open = true, onOpenChange = vi.fn()) {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={open}
					workspaceId="workspace-1"
					initialConfig={savedClineOauthConfig}
					onOpenChange={onOpenChange}
				/>,
			),
		);
	}
	async function changeInput(labelText: string, value: string, category?: "语言模型" | "TTS") {
		const scope = category
			? document.querySelector(`select[aria-label="编辑${category} provider"]`)?.closest("fieldset")
			: document;
		const label = Array.from(scope?.querySelectorAll("label") ?? []).find((label) =>
			label.textContent?.trim().startsWith(labelText),
		);
		const input = label?.querySelector("input");
		if (!input) throw new Error(`找不到输入框 ${labelText}`);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	}
	async function startReplacingSavedKey() {
		const button = findButtonByText(document.body, "替换 Key");
		if (!button) throw new Error("缺少「替换 Key」按钮");
		await act(async () => button.click());
	}
	async function confirmOverwrite() {
		const confirm = findButtonByText(document.body, "确认覆写并保存");
		if (!confirm) throw new Error("缺少覆写确认弹窗");
		await act(async () => confirm.click());
	}
	async function selectValue(label: string, value: string) {
		const select = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
		if (!select) throw new Error(`找不到选项 ${label}`);
		await act(async () => {
			select.value = value;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
	}
	it("只修改用途说明也可保存，保留项目快捷命令及其他条目", async () => {
		const run = { label: "Run", command: "npm start", description: "原有说明", icon: "play" };
		const dev = { label: "Dev", command: "npm run dev" };
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, shortcuts: [run, dev] }}
					onOpenChange={vi.fn()}
				/>,
			),
		);
		const input = document.querySelector<HTMLInputElement>('input[aria-label="Run 快捷命令用途"]');
		if (!input) throw new Error("找不到快捷命令用途说明");
		expect(input.value).toBe("原有说明");
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "本地预览");
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({ shortcuts: [{ ...run, description: "本地预览" }, dev] }),
		);
	});

	it("待命保留时间默认60分钟，修改后标记未保存并统一保存", async () => {
		await renderSettings();
		expect(document.querySelector<HTMLInputElement>('input[aria-label="会话待命保留时间"]')?.value).toBe("60");
		await changeInput("会话待命保留时间", "95");
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				agentSessionUserTurnIdleProcessRetentionDurationMinutes: 95,
			}),
		);
	});

	it.each(["", "0", "-2", "1.5"])("待命保留时间 %s 无效时阻止全部保存", async (value) => {
		await renderSettings();
		await changeInput("会话待命保留时间", value);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(document.body.textContent).toContain("请输入正整数分钟");
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
	});

	it("Antigravity 自动压缩阈值默认显示 600K，修改后归一化保存，清空后保存 null，未改动时不写入保存载荷", async () => {
		await renderSettings();
		const input = document.querySelector<HTMLInputElement>('input[aria-label="Antigravity auto-compact threshold"]');
		expect(input?.value).toBe("600K");

		// 仅改动无关设置时，保存载荷不得包含 antigravityAutoCompactOverride
		await changeInput("会话待命保留时间", "90");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledTimes(1);
		const firstPayload = (useRuntimeConfigSaveMock.mock.calls as unknown[][])[0]?.[0] as
			| Record<string, unknown>
			| undefined;
		expect(firstPayload).toBeDefined();
		expect(Object.hasOwn(firstPayload ?? {}, "antigravityAutoCompactOverride")).toBe(false);

		// 修改为 "500k" 时归一化为 "500K" 保存
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, antigravityAutoCompactOverride: "600K" }}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Antigravity auto-compact threshold", "500k");
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				antigravityAutoCompactOverride: "500K",
			}),
		);

		// 清空输入保存为 null（恢复 Antigravity CLI 原生默认），且配置为 null 时渲染空串并显示 Reset (600K)
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, antigravityAutoCompactOverride: "500K" }}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Antigravity auto-compact threshold", "   ");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				antigravityAutoCompactOverride: null,
			}),
		);

		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig, antigravityAutoCompactOverride: null }}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(
			document.querySelector<HTMLInputElement>('input[aria-label="Antigravity auto-compact threshold"]')?.value,
		).toBe("");
		const resetButton = findButtonByText(document.body, "Reset (600K)");
		expect(resetButton).toBeTruthy();
		await act(async () => resetButton?.click());
		expect(
			document.querySelector<HTMLInputElement>('input[aria-label="Antigravity auto-compact threshold"]')?.value,
		).toBe("600K");
	});

	it.each(["0K", "150%", "4294967296", "abc"])(
		"Antigravity 自动压缩阈值 %s 无效时阻止保存并展示错误提示",
		async (value) => {
			await renderSettings();
			await changeInput("Antigravity auto-compact threshold", value);
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(document.body.textContent).toContain("Antigravity auto-compact threshold:");
			expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		},
	);

	it("未显式落盘且宿主环境存在 AGY_CLI_AUTO_COMPACT_OVERRIDE 时如实展示宿主值，支持一键 Reset (600K) 落盘覆写，且等价写法不误标脏", async () => {
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						antigravityAutoCompactOverride: "600K",
						antigravityAutoCompactOverrideAmbientEnvValue: "700K",
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(
			document.querySelector<HTMLInputElement>('input[aria-label="Antigravity auto-compact threshold"]')?.value,
		).toBe("700K");
		expect(document.body.textContent).toContain("AGY_CLI_AUTO_COMPACT_OVERRIDE=700K");
		const resetButton = findButtonByText(document.body, "Reset (600K)");
		expect(resetButton).toBeTruthy();
		await act(async () => resetButton?.click());
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				antigravityAutoCompactOverride: "600K",
			}),
		);

		// 已配置 600K 时输入等价的 "600k" 不得误标脏或弹出 Reset 按钮
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						antigravityAutoCompactOverride: "600K",
						antigravityAutoCompactOverrideAmbientEnvValue: null,
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Antigravity auto-compact threshold", "600k");
		expect(findButtonByText(document.body, "Reset (600K)")).toBeNull();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);

		// 宿主环境值与默认值 600K 等价（例如 "600k"）且未落盘时，可通过 Pin in config 固化到 config.json
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						antigravityAutoCompactOverride: "600K",
						antigravityAutoCompactOverrideAmbientEnvValue: "600k",
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		const pinButton = findButtonByText(document.body, "Pin in config");
		expect(pinButton).toBeTruthy();
		await act(async () => pinButton?.click());
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				antigravityAutoCompactOverride: "600K",
			}),
		);

		// 宿主环境值非法（如 "invalid-env"）时，未改动 Antigravity 阈值不得阻断其他无关设置的保存
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						antigravityAutoCompactOverride: "600K",
						antigravityAutoCompactOverrideAmbientEnvValue: "invalid-env",
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("会话待命保留时间", "95");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledTimes(1);
		const unrelatedPayload = (useRuntimeConfigSaveMock.mock.calls as unknown[][])[0]?.[0] as
			| Record<string, unknown>
			| undefined;
		expect(unrelatedPayload?.agentSessionUserTurnIdleProcessRetentionDurationMinutes).toBe(95);
		expect(Object.hasOwn(unrelatedPayload ?? {}, "antigravityAutoCompactOverride")).toBe(false);
		expect(Object.hasOwn(unrelatedPayload ?? {}, "codexModelContextWindow")).toBe(false);
		expect(Object.hasOwn(unrelatedPayload ?? {}, "codexAutoCompactTokenLimit")).toBe(false);
		expect(Object.hasOwn(unrelatedPayload ?? {}, "claudeAutoCompactWindow")).toBe(false);
	});

	it("Codex 与 Claude 上下文窗口及自动压缩配置支持简写解析、宿主来源展示、Pin/Reset、置空与跨字段校验", async () => {
		await renderSettings();
		expect(document.querySelector<HTMLInputElement>('input[aria-label="Codex context window"]')?.value).toBe("872K");
		expect(document.querySelector<HTMLInputElement>('input[aria-label="Codex auto-compact threshold"]')?.value).toBe(
			"600K",
		);
		expect(document.querySelector<HTMLInputElement>('input[aria-label="Claude auto-compact window"]')?.value).toBe(
			"600K",
		);

		// 修改三项（含 K 简写）后保存，转换为精确整数 token
		await changeInput("Codex context window", "500k");
		await changeInput("Codex auto-compact threshold", "450k");
		await changeInput("Claude auto-compact window", "700k");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				codexModelContextWindow: 500_000,
				codexAutoCompactTokenLimit: 450_000,
				claudeAutoCompactWindow: 700_000,
			}),
		);

		// 跨字段校验：Codex 压缩阈值高于窗口时阻断保存并提示错误
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig }}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Codex context window", "500K");
		await changeInput("Codex auto-compact threshold", "550K");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Codex auto-compact threshold cannot exceed Codex context window.");

		// Claude 小于 100K 时阻断保存
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig }}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Claude auto-compact window", "50K");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Claude auto-compact window: enter at least 100K tokens");

		// 留空保存为 null（交回宿主 config.toml / settings.json）
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{ ...savedClineOauthConfig }}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Codex context window", " ");
		await changeInput("Codex auto-compact threshold", " ");
		await changeInput("Claude auto-compact window", " ");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				codexModelContextWindow: null,
				codexAutoCompactTokenLimit: null,
				claudeAutoCompactWindow: null,
			}),
		);

		// 宿主来源（~/.codex/config.toml 与 ~/.claude/settings.json）展示与 Pin in config
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						codexModelContextWindow: 872_000,
						codexModelContextWindowExplicitlyConfigured: false,
						codexModelContextWindowAmbientConfigValue: 872_000,
						codexAutoCompactTokenLimit: 600_000,
						codexAutoCompactTokenLimitExplicitlyConfigured: false,
						codexAutoCompactTokenLimitAmbientConfigValue: 600_000,
						claudeAutoCompactWindow: 600_000,
						claudeAutoCompactWindowExplicitlyConfigured: false,
						claudeAutoCompactWindowAmbientOverride: {
							value: "600000",
							source: "settings_json",
						},
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.body.textContent).toContain("model_context_window=872000");
		expect(document.body.textContent).toContain("autoCompactWindow=600000");
		const pinWindowBtn = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Pin Codex context window in config"]',
		);
		const pinClaudeBtn = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Pin Claude auto-compact window in config"]',
		);
		expect(pinWindowBtn).toBeTruthy();
		expect(pinClaudeBtn).toBeTruthy();
		await act(async () => pinWindowBtn?.click());
		await act(async () => pinClaudeBtn?.click());
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				codexModelContextWindow: 872_000,
				claudeAutoCompactWindow: 600_000,
			}),
		);
		const pinnedPayload = (useRuntimeConfigSaveMock.mock.calls as unknown[][])[0]?.[0] as
			| Record<string, unknown>
			| undefined;
		expect(Object.hasOwn(pinnedPayload ?? {}, "codexAutoCompactTokenLimit")).toBe(false);

		// 回归：Codex 窗口显式设为 500K 且未配置阈值时，界面不得误显示 600K；显式固定 600K 阈值后再缩窗口须被前端拦截
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						codexModelContextWindow: 500_000,
						codexModelContextWindowExplicitlyConfigured: true,
						codexModelContextWindowAmbientConfigValue: null,
						codexAutoCompactTokenLimit: 600_000,
						codexAutoCompactTokenLimitExplicitlyConfigured: false,
						codexAutoCompactTokenLimitAmbientConfigValue: null,
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.querySelector<HTMLInputElement>('input[aria-label="Codex auto-compact threshold"]')?.value).toBe(
			"",
		);

		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						codexModelContextWindow: 872_000,
						codexModelContextWindowExplicitlyConfigured: true,
						codexAutoCompactTokenLimit: 600_000,
						codexAutoCompactTokenLimitExplicitlyConfigured: true,
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Codex context window", "500K");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Codex auto-compact threshold cannot exceed Codex context window.");

		// 回归：宿主 config.toml 已有 600K 阈值时，仅缩小窗口到 500K 亦须被前端拦截
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						codexModelContextWindow: 872_000,
						codexModelContextWindowExplicitlyConfigured: false,
						codexModelContextWindowAmbientConfigValue: 872_000,
						codexAutoCompactTokenLimit: 600_000,
						codexAutoCompactTokenLimitExplicitlyConfigured: false,
						codexAutoCompactTokenLimitAmbientConfigValue: 600_000,
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		await changeInput("Codex context window", "500K");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("Codex auto-compact threshold cannot exceed Codex context window.");

		// 回归：Claude 宿主为 "auto" 时不得提供误导性 Pin 按钮；显式置 null 交回宿主时仍展示生效中的宿主值
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						codexModelContextWindow: null,
						codexModelContextWindowExplicitlyConfigured: true,
						codexModelContextWindowAmbientConfigValue: 450_000,
						claudeAutoCompactWindow: 600_000,
						claudeAutoCompactWindowExplicitlyConfigured: false,
						claudeAutoCompactWindowAmbientOverride: {
							value: "auto",
							source: "env",
						},
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.querySelector('button[aria-label="Pin Claude auto-compact window in config"]')).toBeNull();
		expect(document.body.textContent).toContain("Deferring to host");
		expect(document.body.textContent).toContain("model_context_window=450000");

		// 回归：Claude 宿主环境变量为 "auto" 时，提供一键 Clear env 按钮直接落盘 null；单模型覆写不误填/误 Pin
		const clearEnvBtn = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Clear Claude ambient env override"]',
		);
		expect(clearEnvBtn).toBeTruthy();
		await act(async () => clearEnvBtn?.click());
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				claudeAutoCompactWindow: null,
			}),
		);

		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(<RuntimeSettingsDialog open={false} workspaceId="workspace-1" onOpenChange={() => {}} />),
		);
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						codexModelContextWindow: null,
						codexModelContextWindowExplicitlyConfigured: true,
						codexModelContextWindowAmbientConfigValue: 872_000,
						codexAutoCompactTokenLimit: 600_000,
						codexAutoCompactTokenLimitExplicitlyConfigured: false,
						codexAutoCompactTokenLimitAmbientConfigValue: 450_000,
						claudeAutoCompactWindow: 600_000,
						claudeAutoCompactWindowExplicitlyConfigured: false,
						claudeAutoCompactWindowAmbientOverride: {
							value: "150000",
							source: "settings_json_model",
							modelKey: "claude-haiku-4-5",
						},
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		expect(document.querySelector<HTMLInputElement>('input[aria-label="Claude auto-compact window"]')?.value).toBe(
			"600K",
		);
		expect(document.querySelector('button[aria-label="Pin Claude auto-compact window in config"]')).toBeNull();
		expect(document.body.textContent).toContain("Deferring to host");
		expect(document.body.textContent).toContain("Inherited from host");
		const pinThresholdBtn = document.querySelector<HTMLButtonElement>(
			'button[aria-label="Pin Codex auto-compact threshold in config"]',
		);
		await act(async () => pinThresholdBtn?.click());
		expect(document.body.textContent).toContain("(not saved in Kanban config yet). Ready to pin in Kanban config");
	});

	it("Workspace trust policy 默认显示 Worktrees & registered projects，未改动时不写入保存载荷，切换后持久化", async () => {
		await renderSettings();
		const select = document.querySelector<HTMLSelectElement>('select[aria-label="Workspace trust policy"]');
		expect(select).toBeTruthy();
		expect(select?.value).toBe("worktrees_and_registered_projects");
		expect(Array.from(select?.options ?? []).map((option) => option.textContent)).toEqual([
			"Worktrees & registered projects (Default)",
			"Allow all directories",
		]);

		// 仅改动无关设置时，保存载荷不得包含 agentWorkspaceTrustPolicy
		await changeInput("会话待命保留时间", "75");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledTimes(1);
		const unrelatedPayload = (useRuntimeConfigSaveMock.mock.calls as unknown[][])[0]?.[0] as
			| Record<string, unknown>
			| undefined;
		expect(Object.hasOwn(unrelatedPayload ?? {}, "agentWorkspaceTrustPolicy")).toBe(false);

		// 切换为 allow_all 后可保存
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						agentWorkspaceTrustPolicy: "worktrees_and_registered_projects",
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		const freshSelect = document.querySelector<HTMLSelectElement>('select[aria-label="Workspace trust policy"]');
		expect(freshSelect?.value).toBe("worktrees_and_registered_projects");
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);
		await act(async () => {
			if (freshSelect) {
				freshSelect.value = "allow_all";
				freshSelect.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				agentWorkspaceTrustPolicy: "allow_all",
			}),
		);

		// 读取已持久化的 allow_all 并可切回默认档
		useRuntimeConfigSaveMock.mockClear();
		await act(async () =>
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId="workspace-1"
					initialConfig={{
						...savedClineOauthConfig,
						agentWorkspaceTrustPolicy: "allow_all",
					}}
					onOpenChange={() => {}}
				/>,
			),
		);
		const allowAllSelect = document.querySelector<HTMLSelectElement>('select[aria-label="Workspace trust policy"]');
		expect(allowAllSelect?.value).toBe("allow_all");
		await act(async () => {
			if (allowAllSelect) {
				allowAllSelect.value = "worktrees_and_registered_projects";
				allowAllSelect.dispatchEvent(new Event("change", { bubbles: true }));
			}
		});
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				agentWorkspaceTrustPolicy: "worktrees_and_registered_projects",
			}),
		);
	});

	it("语言模型与 TTS 各自选择和添加 Provider，草稿与用途不串组", async () => {
		await renderSettings();
		const providerSelect = (category: "语言模型" | "TTS") =>
			document.querySelector<HTMLSelectElement>(`select[aria-label="编辑${category} provider"]`);
		expect(Array.from(providerSelect("语言模型")?.options ?? []).map((option) => option.textContent)).toEqual([
			"文本服务 · saved-text",
		]);
		const settingsSection = providerSelect("语言模型")?.closest("section");
		expect(settingsSection?.getAttribute("aria-label")).toBe("AI 与播报");
		expect(settingsSection?.textContent).toContain("TTS 模型");
		await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
		await changeInput("显示名称", "独立的语言服务", "语言模型");
		await changeInput("Base URL", "https://example.com/v1", "语言模型");
		await changeInput("API Key", exampleLanguageKey, "语言模型");
		await selectValue("Provider 类型", "speech");
		expect(Array.from(providerSelect("TTS")?.options ?? []).map((option) => option.textContent)).toEqual([
			"我的语音服务 · saved-tts",
		]);
		await act(async () => findButtonByText(document.body, "添加TTS Provider")?.click());
		await changeInput("显示名称", "独立的语音服务", "TTS");
		await changeInput("API Key", exampleSpeechKey, "TTS");
		const speechProtocol = Array.from(
			providerSelect("TTS")?.closest("fieldset")?.querySelectorAll("select") ?? [],
		).find((select) => select.value === "deepinfra");
		expect(Array.from(speechProtocol?.options ?? []).map((option) => option.value)).toEqual(["deepinfra", "alibaba"]);
		await selectValue("Provider 类型", "language_model");
		expect(providerSelect("语言模型")?.value).toBe("2");
		expect(providerSelect("语言模型")?.closest("fieldset")?.querySelector('input[type="password"]')).toHaveProperty(
			"value",
			exampleLanguageKey,
		);
		const allIds = Array.from(document.querySelectorAll("[id]")).map((element) => element.id);
		expect(new Set(allIds).size).toBe(allIds.length);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({
				profile: expect.objectContaining({ providerProtocol: "openai_compatible", displayName: "独立的语言服务" }),
				apiKey: exampleLanguageKey,
			}),
		);
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({
				profile: expect.objectContaining({ providerProtocol: "deepinfra", displayName: "独立的语音服务" }),
				apiKey: exampleSpeechKey,
			}),
		);
	});
	describe("单个 Provider 就地保存、测试与覆写确认", () => {
		beforeEach(() => {
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: savedNotificationSettings,
				providers: [savedNotificationProviders[0], keychainTextProvider, savedNotificationProviders[1]],
				auxiliaryAi: sharedRoutePreferringKeychainText,
				defaultSystemPrompts: { task_name_suggestion: "起名提示词" },
			});
			notificationSettingsMocks.testProvider.mockResolvedValue(successfulConnectionTest);
		});
		const languageEditor = () =>
			document.querySelector('select[aria-label="编辑语言模型 provider"]')?.closest("fieldset");
		const runStateText = () => languageEditor()?.querySelector("[data-provider-run-state]")?.textContent ?? "";

		it("默认选中共享首选档案，常显身份并只显示已存尾号", async () => {
			await renderSettings();
			expect(document.querySelector<HTMLSelectElement>('select[aria-label="编辑语言模型 provider"]')?.value).toBe(
				"1",
			);
			expect(languageEditor()?.querySelector("[data-provider-identity]")?.textContent).toBe(
				"钥匙串文本 · https://api.deepseek.com/v1",
			);
			expect(languageEditor()?.querySelector("[data-provider-id-line]")?.textContent).toBe("ID：keychain-text");
			expect(languageEditor()?.querySelector("[data-provider-saved-credential]")?.textContent).toContain(
				"已存 …a1b2",
			);
			expect(languageEditor()?.querySelector('input[type="password"]')).toBeNull();
			expect(document.body.textContent).toContain("Provider 可单独保存并测试");
			expect(document.body.textContent).toContain("凭据已配置（…a1b2 · 钥匙串）");
		});

		it.each([true, false])("空共享主备保存后使用服务端补选结果，单独保存 %s", async (single) => {
			notificationSettingsMocks.getSettings.mockResolvedValueOnce({
				settings: savedNotificationSettings,
				providers: [keychainTextProvider],
				auxiliaryAi: { ...sharedRoutePreferringKeychainText, sharedRoute: { preferred: null, fallback: null } },
				defaultSystemPrompts: { task_name_suggestion: "起名提示词" },
			});
			notificationSettingsMocks.saveProvider.mockResolvedValue({
				ok: true,
				provider: keychainTextProvider,
				sharedRoute: sharedRoutePreferringKeychainText.sharedRoute,
			});
			await renderSettings();
			const selection = (role: string) =>
				document.querySelector<HTMLSelectElement>(`select[aria-label="共享${role} Provider"]`)?.value;
			expect(selection("首选")).toBe("");
			expect(selection("备用")).toBe("");
			await changeInput("延期兜底", "15");
			await changeInput("显示名称", "更新后的文本服务", "语言模型");
			if (single) {
				await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
				expect(selection("首选")).toBe("keychain-text");
				expect(selection("备用")).toBe("");
			}
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
				expect.objectContaining({ auxiliaryAi: sharedRoutePreferringKeychainText }),
			);
		});

		it("补选回包保留用户在等待期间手选的首选", async () => {
			notificationSettingsMocks.getSettings.mockResolvedValueOnce({
				settings: savedNotificationSettings,
				providers: [
					keychainTextProvider,
					{ ...savedNotificationProviders[0], baseUrl: "https://fixture.invalid", defaultModelId: "model" },
				],
				auxiliaryAi: { ...sharedRoutePreferringKeychainText, sharedRoute: { preferred: null, fallback: null } },
				defaultSystemPrompts: { task_name_suggestion: "起名提示词" },
			});
			let finishSave: (value: unknown) => void = () => {};
			notificationSettingsMocks.saveProvider.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishSave = resolve;
					}),
			);
			await renderSettings();
			await changeInput("显示名称", "更新后的文本服务", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			await selectValue("共享首选 Provider", "saved-text");
			await act(async () =>
				finishSave({
					ok: true,
					provider: keychainTextProvider,
					sharedRoute: sharedRoutePreferringKeychainText.sharedRoute,
				}),
			);
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(notificationSettingsMocks.saveSettings.mock.calls[0]?.[0]).toMatchObject({
				auxiliaryAi: { sharedRoute: { preferred: { modelProviderId: "saved-text" } } },
			});
		});

		it("保存此 Provider 不关窗、不冲掉其他草稿，成功后自动测试", async () => {
			const onOpenChange = vi.fn();
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: { ...keychainTextProvider, displayName: profile.displayName },
			}));
			await renderSettings(true, onOpenChange);
			await changeInput("延期兜底", "15");
			await changeInput("显示名称", "改名后的文本服务", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
				expect.objectContaining({
					profile: expect.objectContaining({ modelProviderId: "keychain-text", displayName: "改名后的文本服务" }),
					apiKey: undefined,
				}),
			);
			expect(document.body.textContent).not.toContain("覆写已保存的 API Key？");
			expect(notificationSettingsMocks.testProvider).toHaveBeenCalledWith({
				modelProviderId: "keychain-text",
				modelId: "text-model",
			});
			expect(runStateText()).toContain("连接正常（HTTP 200）");
			expect(runStateText()).toContain("42 ms");
			expect(onOpenChange).not.toHaveBeenCalled();
			expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
			const fallbackMinutes = Array.from(document.querySelectorAll("label"))
				.find((label) => label.textContent?.trim().startsWith("延期兜底"))
				?.querySelector("input");
			expect(fallbackMinutes?.value).toBe("15");
			expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		});

		it("替换 Key 需先展开，确认弹窗核对尾号，取消不写入，确认后才保存", async () => {
			notificationSettingsMocks.saveProvider.mockResolvedValue({
				ok: true,
				provider: { ...keychainTextProvider, credentialTail: "…zz99" },
			});
			await renderSettings();
			await startReplacingSavedKey();
			await changeInput("API Key", exampleOtherProviderKey, "语言模型");
			expect(languageEditor()?.querySelector("[data-provider-key-prefix-warning]")?.textContent).toContain(
				"sk-ant-",
			);
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			const target = document.querySelector("[data-provider-overwrite-target]");
			expect(target?.getAttribute("data-provider-overwrite-target")).toBe("keychain-text");
			expect(target?.textContent).toContain("…a1b2 → …zz99");
			expect(target?.textContent).toContain("https://api.deepseek.com/v1");
			expect(target?.textContent).not.toContain(exampleOtherProviderKey);
			expect(document.activeElement?.textContent).toBe("取消");
			await act(async () => findButtonByText(document.body, "取消")?.click());
			expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
			expect(document.querySelector("[data-provider-overwrite-target]")).toBeNull();
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			await confirmOverwrite();
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
				expect.objectContaining({ apiKey: exampleOtherProviderKey }),
			);
			expect(languageEditor()?.querySelector("[data-provider-saved-credential]")?.textContent).toContain(
				"已存 …zz99",
			);
		});

		it("整窗 Save 覆写已存 Key 时同样弹确认，取消则一个请求都不发且不关窗", async () => {
			const onOpenChange = vi.fn();
			await renderSettings(true, onOpenChange);
			await startReplacingSavedKey();
			await changeInput("API Key", "example-save", "语言模型");
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(document.querySelector("[data-provider-overwrite-target]")?.textContent).toContain("…a1b2 → …save");
			await act(async () => findButtonByText(document.body, "取消")?.click());
			expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
			expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
			expect(onOpenChange).not.toHaveBeenCalled();
		});

		it("钥匙串锁定的已存 key 替换时同样弹确认，取消不写入", async () => {
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: savedNotificationSettings,
				providers: [
					{
						...keychainTextProvider,
						credentialConfigured: false,
						credentialStored: true,
						credentialTail: null,
						credentialStatusMessage: "系统凭据库不可用或已锁定；可切换到环境变量",
					},
				],
				auxiliaryAi: sharedRoutePreferringKeychainText,
			});
			await renderSettings();
			expect(languageEditor()?.querySelector("[data-provider-saved-credential]")?.textContent).toContain(
				"已存 key · 钥匙串已锁定或不可读",
			);
			await startReplacingSavedKey();
			await changeInput("API Key", "example-4321", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(document.querySelector("[data-provider-overwrite-target]")?.textContent).toContain(
				"已存 key（钥匙串不可读，无法显示尾号） → …4321",
			);
			await act(async () => findButtonByText(document.body, "取消")?.click());
			expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		});

		it("改 Base URL 时提示已存 key 会发往新域名", async () => {
			await renderSettings();
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			expect(languageEditor()?.querySelector("[data-provider-base-url-warning]")?.textContent).toBe(
				"钥匙串中已存的 key 会发往新域名，建议同时替换 Key",
			);
		});

		it("测试中改动档案：结果降为 stale，迟到回包被丢弃，未保存时不可测试", async () => {
			let finishTest: (value: typeof successfulConnectionTest) => void = () => {};
			notificationSettingsMocks.testProvider.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishTest = resolve;
					}),
			);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "测试连接")?.click());
			expect(runStateText()).toBe("正在测试连接…");
			await changeInput("显示名称", "测试中改名", "语言模型");
			expect(runStateText()).toContain("之前的测试结果已失效");
			expect(findButtonByText(document.body, "测试连接")?.disabled).toBe(true);
			await act(async () => finishTest(successfulConnectionTest));
			expect(runStateText()).toContain("之前的测试结果已失效");
			expect(runStateText()).not.toContain("连接正常");
		});

		it("测试失败显示脱敏原因", async () => {
			notificationSettingsMocks.testProvider.mockResolvedValueOnce({
				ok: false,
				failureCode: "authentication_failed",
				httpStatusCode: 401,
				testedModelId: "text-model",
				elapsedMs: 5,
				message: "鉴权失败（HTTP 401）：Key 无效、过期或与当前端点不匹配（当前 …a1b2）",
				testedAt: "2026-12-15T00:00:00.000Z",
			});
			await renderSettings();
			await act(async () => findButtonByText(document.body, "测试连接")?.click());
			expect(runStateText()).toBe(
				"连接失败：鉴权失败（HTTP 401）：Key 无效、过期或与当前端点不匹配（当前 …a1b2） · 模型 text-model",
			);
		});

		const environmentTextProvider = {
			...keychainTextProvider,
			credentialSource: "environment",
			credentialTail: "…9999",
			credentialUpdatedAt: null,
			credentialStored: true,
			credentialEnvironmentVariableName: "KANBAN_MODEL_PROVIDER_KEYCHAIN_TEXT_API_KEY",
		};
		function mockSingleProvider(provider: Record<string, unknown>) {
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: savedNotificationSettings,
				providers: [provider],
				auxiliaryAi: sharedRoutePreferringKeychainText,
				defaultSystemPrompts: { task_name_suggestion: "起名提示词" },
			});
		}
		async function selectCredentialSource(value: "environment" | "system_credential_store") {
			const select = Array.from(languageEditor()?.querySelectorAll("select") ?? []).find((candidate) =>
				Array.from(candidate.options).some((option) => option.value === "system_credential_store"),
			);
			if (!select) throw new Error("缺少凭据来源选项");
			await act(async () => {
				select.value = value;
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
		}

		it("F2 从环境变量切回钥匙串时，钥匙串里保留的旧 key 同样要求覆写确认", async () => {
			mockSingleProvider(environmentTextProvider);
			await renderSettings();
			await selectCredentialSource("system_credential_store");
			await changeInput("API Key", "example-8888", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(document.querySelector("[data-provider-overwrite-target]")?.textContent).toContain(
				"钥匙串中保留的旧 key（无法显示尾号） → …8888",
			);
			await act(async () => findButtonByText(document.body, "取消")?.click());
			expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		});

		it("F3 环境变量凭据改 Base URL 时提示，保存后不自动探活", async () => {
			mockSingleProvider(environmentTextProvider);
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: { ...environmentTextProvider, baseUrl: profile.baseUrl },
			}));
			await renderSettings();
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			expect(languageEditor()?.querySelector("[data-provider-base-url-warning]")?.textContent).toContain("新域名");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
			expect(notificationSettingsMocks.testProvider).not.toHaveBeenCalled();
			expect(runStateText()).toContain("未自动测试");
		});

		it("F4 整窗 Save 部分成功后立即用回包刷新档案，重试替换时按新尾号确认", async () => {
			mockSingleProvider({
				...keychainTextProvider,
				credentialConfigured: false,
				credentialTail: null,
				credentialStored: false,
			});
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ apiKey }) => ({
				ok: true,
				provider: {
					...keychainTextProvider,
					credentialConfigured: true,
					credentialStored: true,
					credentialTail: `…${String(apiKey).slice(-4)}`,
				},
			}));
			notificationSettingsMocks.saveSettings.mockRejectedValueOnce(new Error("设置写入失败"));
			const onOpenChange = vi.fn();
			await renderSettings(true, onOpenChange);
			await changeInput("API Key", "example-aaaa", "语言模型");
			await changeInput("延期兜底", "15");
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(onOpenChange).not.toHaveBeenCalled();
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
			expect(languageEditor()?.querySelector("[data-provider-saved-credential]")?.textContent).toContain(
				"已存 …aaaa",
			);
			expect(languageEditor()?.querySelector('input[type="password"]')).toBeNull();
			await startReplacingSavedKey();
			await changeInput("API Key", "example-bbbb", "语言模型");
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(document.querySelector("[data-provider-overwrite-target]")?.textContent).toContain("…aaaa → …bbbb");
			await act(async () => findButtonByText(document.body, "取消")?.click());
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
		});

		it("F5 单档案保存中锁定该档案输入，并禁用整窗 Save", async () => {
			let finishSave: (value: unknown) => void = () => {};
			notificationSettingsMocks.saveProvider.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						finishSave = resolve;
					}),
			);
			await renderSettings();
			await changeInput("显示名称", "保存中的名字", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			const displayNameInput = Array.from(languageEditor()?.querySelectorAll("label") ?? [])
				.find((label) => label.textContent?.trim().startsWith("显示名称"))
				?.querySelector("input");
			expect(displayNameInput?.closest("fieldset:disabled")).not.toBeNull();
			expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);
			await act(async () =>
				finishSave({ ok: true, provider: { ...keychainTextProvider, displayName: "保存中的名字" } }),
			);
			expect(displayNameInput?.closest("fieldset:disabled")).toBeNull();
		});

		it("F9 取消替换或取消覆写确认后按是否仍有改动重算状态", async () => {
			await renderSettings();
			await act(async () => findButtonByText(document.body, "测试连接")?.click());
			expect(runStateText()).toContain("连接正常");
			await startReplacingSavedKey();
			await changeInput("API Key", "example-cccc", "语言模型");
			expect(runStateText()).toContain("之前的测试结果已失效");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			await act(async () => findButtonByText(document.body, "取消")?.click());
			expect(runStateText()).toContain("之前的测试结果已失效");
			await act(async () => findButtonByText(document.body, "取消替换")?.click());
			expect(runStateText()).toBe("");
		});

		it("F11 行内提示与「新密钥待保存」先 trim 再判断", async () => {
			await renderSettings();
			await startReplacingSavedKey();
			await changeInput("API Key", "   ", "语言模型");
			expect(languageEditor()?.textContent).not.toContain("新密钥待保存");
			await changeInput("API Key", "      sk-ant-only", "语言模型");
			expect(languageEditor()?.querySelector("[data-provider-key-prefix-warning]")?.textContent).toContain(
				"sk-ant-",
			);
		});

		it("F12 草稿切换凭据来源未保存时，用途区显示「凭据来源待保存」", async () => {
			await renderSettings();
			await selectCredentialSource("environment");
			expect(document.body.textContent).toContain("凭据来源待保存");
			expect(document.body.textContent).not.toContain("…a1b2 · 环境变量");
		});

		const unboundTextProvider = {
			...keychainTextProvider,
			modelProviderId: "unbound-text",
			displayName: "未绑定文本",
		};
		const providerBaseUrlWarning = () =>
			languageEditor()?.querySelector("[data-provider-base-url-warning]")?.textContent ?? null;

		it("R2 已存钥匙串档案切到环境变量来源保存后不自动探活，并说明原因", async () => {
			mockSingleProvider({
				...unboundTextProvider,
				credentialConfigured: false,
				credentialStored: false,
				credentialTail: null,
			});
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: {
					...profile,
					credentialConfigured: true,
					credentialTail: "…9999",
					credentialStored: false,
					credentialStatusMessage: null,
				},
			}));
			await renderSettings();
			await selectCredentialSource("environment");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
			expect(notificationSettingsMocks.testProvider).not.toHaveBeenCalled();
			expect(runStateText()).toContain("凭据来源已变更");
		});

		it("R2 上次保存不可测（缺模型）的环境变量档案补齐后不自动探活", async () => {
			mockSingleProvider({
				...environmentTextProvider,
				...unboundTextProvider,
				credentialSource: "environment",
				defaultModelId: undefined,
			});
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: { ...environmentTextProvider, ...profile },
			}));
			await renderSettings();
			await changeInput("默认文本模型", "text-model", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.testProvider).not.toHaveBeenCalled();
			expect(runStateText()).toContain("未自动测试");
			expect(runStateText()).not.toContain("端点已变更");
		});

		it("R2 草稿清空 Base URL 但回包端点不变（预设回填）时照常自动探活", async () => {
			mockSingleProvider(unboundTextProvider);
			notificationSettingsMocks.saveProvider.mockResolvedValue({ ok: true, provider: unboundTextProvider });
			await renderSettings();
			await changeInput("Base URL", "", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.testProvider).toHaveBeenCalledTimes(1);
		});

		it("R2 刚输入新钥匙串 key 时，即使改了端点也自动探活", async () => {
			mockSingleProvider({
				...unboundTextProvider,
				credentialConfigured: false,
				credentialStored: false,
				credentialTail: null,
			});
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: { ...profile, credentialConfigured: true, credentialTail: "…dddd", credentialStored: true },
			}));
			await renderSettings();
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			await changeInput("API Key", "example-dddd", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.testProvider).toHaveBeenCalledTimes(1);
		});

		it("R3 勾选删除 key 时改 Base URL 不提示", async () => {
			mockSingleProvider(unboundTextProvider);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "删除已保存密钥（待保存）")?.click());
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			expect(providerBaseUrlWarning()).toBeNull();
		});

		it("R3 从环境变量切回钥匙串、留空 key 并改 Base URL 时提示钥匙串旧 key 会发往新域名", async () => {
			mockSingleProvider(environmentTextProvider);
			await renderSettings();
			await selectCredentialSource("system_credential_store");
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			expect(providerBaseUrlWarning()).toBe("钥匙串中已存的 key 会发往新域名，建议同时替换 Key");
		});

		it("R3 环境变量来源只按环境变量判断，不用钥匙串的 credentialStored", async () => {
			mockSingleProvider({
				...environmentTextProvider,
				credentialConfigured: false,
				credentialTail: null,
				credentialStored: true,
				credentialStatusMessage: "未设置环境变量 KANBAN_MODEL_PROVIDER_KEYCHAIN_TEXT_API_KEY",
			});
			await renderSettings();
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			expect(providerBaseUrlWarning()).toBeNull();
			mockSingleProvider(environmentTextProvider);
			await renderSettings(false);
			await renderSettings();
			await changeInput("Base URL", "https://other.example.com/v1", "语言模型");
			expect(providerBaseUrlWarning()).toBe(
				"环境变量中的 key（如已设置）会发往新域名；保存后不会自动测试，请确认新端点可信",
			);
		});

		it("R6 API Key 只输入空白时不标记改动、不让测试结果失效", async () => {
			await renderSettings();
			await act(async () => findButtonByText(document.body, "测试连接")?.click());
			await startReplacingSavedKey();
			await changeInput("API Key", "   ", "语言模型");
			expect(runStateText()).toContain("连接正常");
			expect(findButtonByText(document.body, "测试连接")?.disabled).toBe(false);
			expect(findButtonByText(document.body, "保存此 Provider")?.disabled).toBe(true);
			await changeInput("API Key", "example-real", "语言模型");
			await changeInput("API Key", "", "语言模型");
			expect(findButtonByText(document.body, "保存此 Provider")?.disabled).toBe(true);
		});

		const providerIdProblem = () =>
			languageEditor()?.querySelector("[data-provider-id-problem]")?.textContent ?? null;
		/** Provider ID 只在「高级连接设置」里可编辑：主区不得出现 ID 输入框。 */
		const advancedProviderIdInput = () => {
			const inputs = Array.from(languageEditor()?.querySelectorAll("label") ?? [])
				.filter((label) => label.textContent?.trim().startsWith("Provider ID"))
				.map((label) => label.querySelector("input"));
			expect(inputs).toHaveLength(1);
			const input = inputs[0];
			expect(input?.closest("details")?.querySelector("summary")?.textContent).toBe("高级连接设置");
			return input ?? null;
		};
		async function typeAdvancedProviderId(value: string) {
			const input = advancedProviderIdInput();
			if (!input) throw new Error("缺少高级设置里的 Provider ID 输入框");
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
		}
		const zodProviderIdIssueMessage = JSON.stringify([
			{
				origin: "string",
				code: "invalid_format",
				format: "regex",
				pattern: "/^[a-z0-9-]+$/u",
				path: ["profile", "modelProviderId"],
				message: "Invalid string: must match pattern /^[a-z0-9-]+$/u",
			},
		]);

		it.each(["My-Provider", "my_provider", "my provider"])(
			"Provider ID「%s」不合规：显示中文说明并禁用单存与整窗 Save",
			async (invalidId) => {
				const onOpenChange = vi.fn();
				await renderSettings(true, onOpenChange);
				await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
				await typeAdvancedProviderId(invalidId);
				expect(providerIdProblem()).toContain("只能包含小写字母、数字和连字符（-），例如 my-openai");
				expect(findButtonByText(document.body, "保存此 Provider")?.disabled).toBe(true);
				await act(async () => findButtonByText(document.body, "Save")?.click());
				expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
				expect(onOpenChange).not.toHaveBeenCalled();
				expect(document.body.textContent).toContain(
					"档案「新语言模型服务」的 Provider ID 只能包含小写字母、数字和连字符（-），例如 my-openai",
				);
			},
		);

		it("Provider ID 一键规范化，不静默改写输入", async () => {
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			await typeAdvancedProviderId("My_Open AI!");
			const providerIdInput = advancedProviderIdInput();
			expect(providerIdInput?.value).toBe("My_Open AI!");
			await act(async () => findButtonByText(document.body, "改为 my-open-ai")?.click());
			expect(providerIdInput?.value).toBe("my-open-ai");
			expect(providerIdProblem()).toBeNull();
			expect(findButtonByText(document.body, "保存此 Provider")?.disabled).toBe(false);
		});

		const providerIdLine = () => languageEditor()?.querySelector("[data-provider-id-line]")?.textContent ?? null;

		it("新建自定义档案按显示名称就地生成 ID：丢弃中文，空则回退 provider-N", async () => {
			mockSingleProvider(keychainTextProvider);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			expect(providerIdLine()).toBe("ID：provider-2");
			await changeInput("显示名称", "我的 OpenAI", "语言模型");
			expect(providerIdLine()).toBe("ID：openai");
			await changeInput("显示名称", "我的接口", "语言模型");
			expect(providerIdLine()).toBe("ID：provider-2");
			await changeInput("显示名称", "My_Gateway 2", "语言模型");
			expect(providerIdLine()).toBe("ID：my-gateway-2");
		});

		it("与已有 ID 冲突时加后缀；手动改过 ID 后不再跟随显示名称", async () => {
			mockSingleProvider(keychainTextProvider);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			await changeInput("显示名称", "Keychain Text", "语言模型");
			expect(providerIdLine()).toBe("ID：keychain-text-2");
			await typeAdvancedProviderId("my-custom-id");
			await changeInput("显示名称", "Another Name", "语言模型");
			expect(providerIdLine()).toBe("ID：my-custom-id");
		});

		it("主编辑区不出现 ID 输入框，已保存档案的 ID 在高级设置里也不可编辑", async () => {
			await renderSettings();
			expect(advancedProviderIdInput()?.disabled).toBe(true);
		});

		const testModelHint = () => languageEditor()?.querySelector("[data-provider-test-model]")?.textContent ?? null;
		function mockProviderWithRoute(defaultModelId: string | undefined, routedModelId: string | null) {
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: savedNotificationSettings,
				providers: [{ ...keychainTextProvider, defaultModelId }],
				auxiliaryAi: {
					...sharedRoutePreferringKeychainText,
					sharedRoute: {
						preferred: { modelProviderId: "keychain-text", modelId: routedModelId, reasoning: "kanban_default" },
						fallback: null,
					},
				},
			});
		}

		it("没有默认模型时按用途路由显示将测试的模型，并在保存后自动测试", async () => {
			mockProviderWithRoute(undefined, "routed-model");
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: { ...keychainTextProvider, ...profile, defaultModelId: undefined, credentialConfigured: true },
			}));
			await renderSettings();
			expect(testModelHint()).toBe("将测试：routed-model（来源：用途路由）");
			expect(findButtonByText(document.body, "测试连接")?.disabled).toBe(false);
			await changeInput("显示名称", "改名触发保存", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.testProvider).toHaveBeenCalledWith({
				modelProviderId: "keychain-text",
				modelId: "routed-model",
			});
		});

		it("路由未指定模型时回退默认模型", async () => {
			mockProviderWithRoute("text-model", null);
			await renderSettings();
			expect(testModelHint()).toBe("将测试：text-model（来源：默认模型）");
		});

		it("推算不出模型时禁用测试连接并提示", async () => {
			mockProviderWithRoute(undefined, null);
			await renderSettings();
			expect(findButtonByText(document.body, "测试连接")?.disabled).toBe(true);
			expect(testModelHint()).toBe(
				"没有可测试的模型：请填写「默认文本模型」，或在「语言模型用途」里为该 Provider 选择模型",
			);
		});

		const routeBinding = (modelProviderId: string, modelId: string | null) => ({
			modelProviderId,
			modelId,
			reasoning: "kanban_default",
		});
		const allPurposes = [
			"task_name_suggestion",
			"conversation_session_naming",
			"task_topic_classification",
			"task_project_assignment_analysis",
			"task_lookup_candidate_recall",
			"task_lookup_candidate_explanation",
			"task_lookup_conversation",
			"task_indexing_support_relation_analysis",
			"mainline_train_failure_assessment",
			"backlog_task_start_readiness_assessment",
			"independent_task_creation_draft_generation",
			"notification_assessment",
		];
		function mockProviderWithAuxiliaryAi(
			auxiliaryAi: Record<string, unknown>,
			provider: Record<string, unknown> = { ...keychainTextProvider, defaultModelId: undefined },
			legacyDefaultAiRoutes: Record<string, unknown> = {},
		) {
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: savedNotificationSettings,
				providers: [provider],
				auxiliaryAi: { purposeRoutes: {}, systemPrompts: {}, ...auxiliaryAi },
				legacyDefaultAiRoutes,
				defaultSystemPrompts: { task_name_suggestion: "起名提示词" },
			});
		}

		it("F3 多个用途绑定同一 Provider 的不同模型时，预告按用途枚举顺序，测试请求带上预告的模型", async () => {
			mockProviderWithAuxiliaryAi({
				sharedRoute: { preferred: null, fallback: null },
				purposeRoutes: {
					notification_assessment: { preferred: routeBinding("keychain-text", "model-a"), fallback: null },
					task_name_suggestion: { preferred: routeBinding("keychain-text", "model-b"), fallback: null },
				},
			});
			await renderSettings();
			expect(testModelHint()).toBe("将测试：model-b（来源：用途路由）");
			await act(async () => findButtonByText(document.body, "测试连接")?.click());
			expect(notificationSettingsMocks.testProvider).toHaveBeenCalledWith({
				modelProviderId: "keychain-text",
				modelId: "model-b",
			});
		});

		it("F4 全部用途单独配置时不预告共享路由里未被使用的模型", async () => {
			mockProviderWithAuxiliaryAi({
				sharedRoute: { preferred: routeBinding("keychain-text", "unused-model"), fallback: null },
				purposeRoutes: Object.fromEntries(
					allPurposes.map((purpose) => [
						purpose,
						{ preferred: routeBinding("keychain-text", "new-model"), fallback: null },
					]),
				),
			});
			await renderSettings();
			expect(testModelHint()).toBe("将测试：new-model（来源：用途路由）");
		});

		it("F10 默认模型纯空白视为未设置，保存时去掉首尾空白", async () => {
			mockProviderWithAuxiliaryAi(
				{ sharedRoute: { preferred: null, fallback: null } },
				{ ...keychainTextProvider, defaultModelId: "   " },
			);
			notificationSettingsMocks.saveProvider.mockImplementation(async ({ profile }) => ({
				ok: true,
				provider: { ...keychainTextProvider, ...profile },
			}));
			await renderSettings();
			expect(findButtonByText(document.body, "测试连接")?.disabled).toBe(true);
			expect(testModelHint()).toContain("没有可测试的模型");
			await changeInput("默认文本模型", "  trimmed-model  ", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
				expect.objectContaining({ profile: expect.objectContaining({ defaultModelId: "trimmed-model" }) }),
			);
		});

		it("F1 自动生成 ID 避开已保存用途路由与旧版隐式路由引用的悬空 ID", async () => {
			mockProviderWithAuxiliaryAi(
				{
					sharedRoute: { preferred: routeBinding("keychain-text", null), fallback: null },
					purposeRoutes: {
						task_name_suggestion: { preferred: routeBinding("team-ai", "internal-model"), fallback: null },
					},
				},
				keychainTextProvider,
				{ notification_assessment: { preferred: routeBinding("legacy-ai", null), fallback: null } },
			);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			await changeInput("显示名称", "Team AI", "语言模型");
			expect(providerIdLine()).toBe("ID：team-ai-2");
			await changeInput("显示名称", "Legacy AI", "语言模型");
			expect(providerIdLine()).toBe("ID：legacy-ai-2");
		});

		it("F1 草稿路由引用新档案自身的 ID 时，跟随显示名称不会与自己冲突", async () => {
			mockProviderWithAuxiliaryAi(
				{ sharedRoute: { preferred: routeBinding("keychain-text", null), fallback: null } },
				keychainTextProvider,
			);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			await changeInput("显示名称", "我的 OpenAI", "语言模型");
			expect(providerIdLine()).toBe("ID：openai");
			await selectValue("共享备用 Provider", "openai");
			await changeInput("显示名称", "OpenAI", "语言模型");
			expect(providerIdLine()).toBe("ID：openai");
		});

		it("F7 长显示名冲突时生成的 ID 不超过 80 字符且不撞已占用 ID", async () => {
			const longId = "a".repeat(80);
			mockProviderWithAuxiliaryAi(
				{ sharedRoute: { preferred: routeBinding("keychain-text", null), fallback: null } },
				{ ...keychainTextProvider, modelProviderId: longId, displayName: "长 ID 档案" },
			);
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			await changeInput("显示名称", "A".repeat(90), "语言模型");
			const generatedId = providerIdLine()?.replace("ID：", "") ?? "";
			expect(generatedId.length).toBeLessThanOrEqual(80);
			expect(generatedId).not.toBe(longId);
			expect(providerIdProblem()).toBeNull();
			expect(findButtonByText(document.body, "保存此 Provider")?.disabled).toBe(false);
			await typeAdvancedProviderId("A".repeat(81));
			const suggestion = Array.from(languageEditor()?.querySelectorAll("button") ?? [])
				.map((button) => button.textContent ?? "")
				.find((text) => text.startsWith("改为 "))
				?.replace("改为 ", "");
			expect(suggestion?.length).toBeLessThanOrEqual(80);
			expect(suggestion).not.toBe(longId);
		});

		it.each(["", "中文", "!!!"])("ID「%s」推导不出规范化建议时，提示不说可一键修正", async (invalidId) => {
			await renderSettings();
			await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
			await typeAdvancedProviderId(invalidId);
			const problem = languageEditor()?.querySelector("[data-provider-id-problem]");
			expect(problem?.textContent).toContain("请在「高级连接设置」中修改");
			expect(problem?.textContent).not.toContain("一键修正");
			expect(problem?.querySelector("button")).toBeNull();
		});

		it("F7 语音档案高级设置折叠时，ID 不合规的提示与规范化按钮出现在主区", async () => {
			await renderSettings();
			await selectValue("Provider 类型", "speech");
			await act(async () => findButtonByText(document.body, "添加TTS Provider")?.click());
			const speechEditor = () =>
				document.querySelector('select[aria-label="编辑TTS provider"]')?.closest("fieldset");
			const idInput = Array.from(speechEditor()?.querySelectorAll("label") ?? [])
				.find((label) => label.textContent?.trim().startsWith("Provider ID"))
				?.querySelector("input");
			if (!idInput) throw new Error("缺少 TTS 高级设置里的 Provider ID 输入框");
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(idInput, "My TTS");
				idInput.dispatchEvent(new Event("input", { bubbles: true }));
			});
			const problem = speechEditor()?.querySelector("[data-provider-id-problem]");
			expect(problem?.closest("details")).toBeNull();
			expect(problem?.textContent).toContain("只能包含小写字母、数字和连字符（-），例如 my-openai");
			expect(problem?.textContent).toContain("改为 my-tts");
			expect(findButtonByText(document.body, "保存此 Provider")?.disabled).toBe(true);
		});

		it("后端返回 zod 校验错误时，单存与整窗 Save 都显示中文而非 JSON", async () => {
			notificationSettingsMocks.saveProvider.mockRejectedValue(new Error(zodProviderIdIssueMessage));
			await renderSettings();
			await changeInput("显示名称", "触发后端校验", "语言模型");
			await act(async () => findButtonByText(document.body, "保存此 Provider")?.click());
			expect(runStateText()).toBe("保存失败：Provider ID：只能包含小写字母、数字和连字符（-），例如 my-openai");
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(document.body.textContent).toContain(
				"档案「触发后端校验（keychain-text）」保存失败：Provider ID：只能包含小写字母、数字和连字符（-），例如 my-openai",
			);
			expect(document.body.textContent).not.toContain("invalid_format");
			expect(document.body.textContent).not.toContain('"path"');
		});

		it("F13 环境变量名取后端下发的字段", async () => {
			mockSingleProvider({
				...environmentTextProvider,
				credentialEnvironmentVariableName: "BACKEND_PROVIDED_VARIABLE",
			});
			await renderSettings();
			expect(languageEditor()?.textContent).toContain("BACKEND_PROVIDED_VARIABLE");
		});
	});

	describe("上游已下架模型的推理档位", () => {
		const presetModel = (id: string, reasoning: string[]) => ({ id, name: id, imageInput: true, reasoning });
		// 预设夹具：gpt-5.2 在架（支持关闭思考），gpt-5-pro 已下架且只支持 High。
		const openAiPreset = {
			id: "openai",
			name: "OpenAI",
			baseUrl: "https://fixture.invalid/v1",
			models: [presetModel("gpt-5.2", ["none", "low", "medium", "high", "xhigh"])],
			retiredModels: [presetModel("gpt-5-pro", ["high"])],
		};
		function mockSharedRoute(modelId: string | null, reasoning: string, defaultModelId?: string) {
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: savedNotificationSettings,
				providers: [{ ...keychainTextProvider, adapterId: "openai", defaultModelId }],
				auxiliaryAi: {
					sharedRoute: { preferred: { modelProviderId: "keychain-text", modelId, reasoning }, fallback: null },
					purposeRoutes: {},
					systemPrompts: {},
				},
				providerPresets: [openAiPreset],
				defaultSystemPrompts: { task_name_suggestion: "起名提示词" },
			});
		}
		const reasoningSelect = () =>
			document.querySelector<HTMLSelectElement>('select[aria-label="共享首选 Reasoning effort"]');
		const reasoningOptions = () => Array.from(reasoningSelect()?.options ?? []).map((option) => option.value);
		const modelInput = () => document.querySelector<HTMLInputElement>('input[aria-label="共享首选模型"]');

		it.each([
			["显式绑定下架模型", "gpt-5-pro", undefined],
			["继承 Provider 默认模型", null, "gpt-5-pro"],
		] as const)("%s时只提供目录里该模型支持的推理档位", async (_case, modelId, defaultModelId) => {
			mockSharedRoute(modelId, "kanban_default", defaultModelId);
			await renderSettings();
			expect(reasoningOptions()).toEqual(["kanban_default", "provider_default", "high"]);
		});

		it("改用下架模型时重置它不支持的推理档位", async () => {
			mockSharedRoute("gpt-5.2", "none");
			await renderSettings();
			expect(reasoningSelect()?.value).toBe("none");
			const input = modelInput();
			if (!input) throw new Error("缺少共享首选模型输入框");
			await act(async () => {
				Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "gpt-5-pro");
				input.dispatchEvent(new Event("input", { bubbles: true }));
			});
			expect(reasoningSelect()?.value).toBe("kanban_default");
			expect(reasoningOptions()).toEqual(["kanban_default", "provider_default", "high"]);
		});

		it("下架模型不出现在模型建议列表里", async () => {
			mockSharedRoute("gpt-5-pro", "kanban_default");
			await renderSettings();
			const listId = modelInput()?.getAttribute("list");
			const suggestions = Array.from(
				(listId ? document.getElementById(listId) : null)?.querySelectorAll("option") ?? [],
			).map((option) => option.value);
			expect(suggestions).toEqual(["gpt-5.2"]);
		});
	});

	it("没有 Provider 时两组分别显示空状态，浏览器语音无需创建凭据", async () => {
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: { ...savedNotificationSettings, speechProvider: "browser", notificationSpeechBinding: null },
			providers: [],
		});
		await renderSettings();
		expect(document.body.textContent).toContain("尚未配置语言模型 Provider");
		await selectValue("Provider 类型", "speech");
		expect(document.body.textContent).toContain("尚未配置TTS Provider");
		expect(document.querySelectorAll('input[type="password"]')).toHaveLength(0);
		await changeInput("延期兜底", "15");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
	});

	it.each(["保存", "试听"] as const)("%s 期间禁用共享语言选择，完成后恢复", async (operation) => {
		await renderSettings();
		const languageSelect = document.querySelector<HTMLSelectElement>("#notification-intelligence-selection-5");
		if (!languageSelect) throw new Error("缺少共享语言选择");
		expect(languageSelect.disabled).toBe(false);
		let finishOperation = () => {};
		const pendingOperation = new Promise<void>((resolve) => {
			finishOperation = resolve;
		});
		if (operation === "保存") {
			await changeInput("延期兜底", "15");
			notificationSettingsMocks.saveSettings.mockImplementationOnce(async () => {
				await pendingOperation;
				return { ok: true };
			});
		} else {
			notificationSettingsMocks.previewSpeech.mockReturnValueOnce(pendingOperation);
		}
		await act(async () =>
			findButtonByText(document.body, operation === "保存" ? "Save" : "试听已保存设置（产生 API 费用）")?.click(),
		);
		try {
			expect(languageSelect.disabled).toBe(true);
			expect(languageSelect.value).toBe("zh-CN");
		} finally {
			await act(async () => finishOperation());
		}
		expect(languageSelect.disabled).toBe(false);
	});

	it("统一保存多个 Provider 草稿和通知设置，显示已保存凭据，试听不隐式保存", async () => {
		const onOpenChange = vi.fn();
		await renderSettings(true, onOpenChange);
		await selectValue("Provider 类型", "speech");
		expect(document.querySelector<HTMLSelectElement>('select[aria-label="编辑TTS provider"]')?.value).toBe("1");
		expect(document.body.textContent).toContain(
			"已保存：我的语音服务（saved-tts） · 系统钥匙串 · 凭据已配置（不回显）",
		);
		expect(findButtonByText(document.body, "保存 provider")).toBeNull();
		expect(findButtonByText(document.body, "保存 AI 与语音设置")).toBeNull();
		await act(async () => findButtonByText(document.body, "试听已保存设置（产生 API 费用）")?.click());
		expect(notificationSettingsMocks.previewSpeech).toHaveBeenCalledTimes(1);
		expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
		await startReplacingSavedKey();
		await changeInput("API Key", exampleReplacementKey);
		await selectValue("Provider 类型", "language_model");
		await selectValue("编辑语言模型 provider", "0");
		await changeInput("显示名称", "新的文本服务名称");
		await selectValue("Provider 类型", "speech");
		await selectValue("编辑TTS provider", "1");
		expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe(exampleReplacementKey);
		const language = document.querySelector<HTMLSelectElement>("#notification-intelligence-selection-5");
		if (!language) throw new Error("缺少语言选择");
		await act(async () => {
			language.value = "en-US";
			language.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		await confirmOverwrite();
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(2);
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({ apiKey: exampleReplacementKey }),
		);
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
			expect.objectContaining({ summaryLanguage: "en-US" }),
		);
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledTimes(1);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
	it.each(["未编辑", "修改名称", "输入密钥", "用途绑定"] as const)(
		"添加 Provider 后统一保存：%s 草稿只在编辑或绑定后持久化",
		async (draftAction) => {
			const onOpenChange = vi.fn();
			await renderSettings(true, onOpenChange);
			await selectValue("Provider 类型", "speech");
			await act(async () => findButtonByText(document.body, "添加TTS Provider")?.click());
			expect(document.querySelector<HTMLSelectElement>('select[aria-label="编辑TTS provider"]')?.value).toBe("2");
			if (draftAction === "修改名称") await changeInput("显示名称", "新的语音服务", "TTS");
			if (draftAction === "输入密钥") await changeInput("API Key", "test-only-new-provider");
			if (draftAction === "用途绑定") {
				const binding = document.querySelector<HTMLSelectElement>("#notification-intelligence-selection-9");
				if (!binding) throw new Error("缺少 TTS Provider 绑定");
				await act(async () => {
					binding.value = "provider-3";
					binding.dispatchEvent(new Event("change", { bubbles: true }));
				});
			}
			await changeInput("延期兜底", "15");
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(draftAction === "未编辑" ? 0 : 1);
			if (draftAction !== "未编辑")
				expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
					expect.objectContaining({
						profile: expect.objectContaining({ modelProviderId: "provider-3" }),
					}),
				);
			expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
				expect.objectContaining({
					fallbackAfterMinutes: 15,
					notificationSpeechBinding: {
						modelProviderId: draftAction === "用途绑定" ? "provider-3" : "saved-tts",
						modelId: "hexgrad/Kokoro-82M",
					},
				}),
			);
			expect(onOpenChange).toHaveBeenCalledWith(false);
		},
	);
	it("取消丢弃密钥删除和表单草稿；重新打开回到 General", async () => {
		const onOpenChange = vi.fn();
		await renderSettings(true, onOpenChange);
		const body = document.querySelector('[data-settings-section="general"]')?.parentElement;
		if (!body) throw new Error("缺少滚动容器");
		body.scrollTo = vi.fn();
		await act(async () => findButtonByText(document.body, "Notifications")?.click());
		expect(findButtonByText(document.body, "Notifications")?.getAttribute("aria-current")).toBe("location");
		await selectValue("Provider 类型", "speech");
		await act(async () => findButtonByText(document.body, "删除已保存密钥（待保存）")?.click());
		await changeInput("显示名称", "待丢弃的名称", "TTS");
		await act(async () => findButtonByText(document.body, "Cancel")?.click());
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		await renderSettings(false);
		await renderSettings();
		expect(findButtonByText(document.body, "General")?.getAttribute("aria-current")).toBe("location");
		expect(findButtonByText(document.body, "Notifications")?.getAttribute("aria-current")).toBeNull();
		expect(document.body.textContent).not.toContain("待丢弃的名称");
		expect(findButtonByText(document.body, "撤销删除密钥")).toBeNull();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);
	});
	it("在通知设置切换声音模式，保存后重开保留选择，取消丢弃修改", async () => {
		const onOpenChange = vi.fn();
		notificationSettingsMocks.saveSettings.mockImplementation(async (settings) => {
			notificationSettingsMocks.getSettings.mockResolvedValue({ settings, providers: savedNotificationProviders });
			return { ok: true };
		});
		const getSoundModeSelect = () => {
			const select = document.querySelector<HTMLSelectElement>("#notification-sound-mode");
			if (!select) throw new Error("缺少通知声音模式选项");
			return select;
		};
		async function chooseSoundMode(value: "chime" | "off") {
			const select = getSoundModeSelect();
			await act(async () => {
				select.value = value;
				select.dispatchEvent(new Event("change", { bubbles: true }));
			});
		}

		await renderSettings(true, onOpenChange);
		const soundModeSelect = getSoundModeSelect();
		const notificationsAnchor = document.querySelector('[data-settings-section="notifications"]');
		const taskAnalysisAnchor = document.querySelector('[data-settings-section="task-analysis"]');
		if (!notificationsAnchor || !taskAnalysisAnchor) throw new Error("缺少设置分区锚点");
		expect(notificationsAnchor.compareDocumentPosition(soundModeSelect)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(soundModeSelect.compareDocumentPosition(taskAnalysisAnchor)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
		expect(Array.from(soundModeSelect.options, (option) => option.text)).toEqual(["AI 摘要语音", "仅提示音", "静音"]);
		expect(soundModeSelect.value).toBe("summary");

		await chooseSoundMode("chime");
		expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith({
			...savedNotificationSettings,
			speechMode: "chime",
		});
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		expect(onOpenChange).toHaveBeenCalledWith(false);
		await renderSettings(false);
		await renderSettings(true, onOpenChange);
		expect(getSoundModeSelect().value).toBe("chime");

		await chooseSoundMode("off");
		expect(getSoundModeSelect().value).toBe("off");
		await act(async () => findButtonByText(document.body, "Cancel")?.click());
		expect(onOpenChange).toHaveBeenCalledTimes(2);
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledTimes(1);
		await renderSettings(false);
		await renderSettings();
		expect(getSoundModeSelect().value).toBe("chime");
	});
	it("已落盘的坏文本绑定显示为已失效而非伪装成默认配置，且不阻止保存其它字段", async () => {
		const onOpenChange = vi.fn();
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: {
				...savedNotificationSettings,
				notificationAssessmentBinding: { modelProviderId: "saved-tts", modelId: "text-model" },
			},
			providers: savedNotificationProviders,
			auxiliaryAi: {
				sharedRoute: { preferred: null, fallback: null },
				purposeRoutes: {
					notification_assessment: {
						preferred: { modelProviderId: "saved-tts", modelId: "text-model", reasoning: "kanban_default" },
						fallback: null,
					},
				},
				systemPrompts: {},
			},
			defaultSystemPrompts: { notification_assessment: "内置通知摘要指令" },
		});
		await renderSettings(true, onOpenChange);
		await selectValue("按用途查看", "notification_assessment");
		const taskNameBinding = document.querySelector<HTMLSelectElement>('select[aria-label="用途首选 Provider"]');
		expect(taskNameBinding?.value).toBe("saved-tts");
		expect(taskNameBinding?.selectedOptions[0]?.textContent).toContain("已失效");
		await changeInput("延期兜底", "25");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
			expect.objectContaining({ fallbackAfterMinutes: 25 }),
		);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
	it("旧版用途可继承当前共享路由，保存时无需改动共享路由", async () => {
		const sharedRoute = {
			preferred: { modelProviderId: "saved-text", modelId: null, reasoning: "kanban_default" },
			fallback: null,
		};
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: savedNotificationSettings,
			providers: [{ ...savedNotificationProviders[0], baseUrl: "https://example.invalid" }],
			auxiliaryAi: { sharedRoute, purposeRoutes: {}, systemPrompts: {} },
			legacyDefaultAiRoutes: { notification_assessment: { preferred: null, fallback: null } },
			defaultSystemPrompts: { notification_assessment: "通知提示词" },
		});
		await renderSettings();
		await selectValue("按用途查看", "notification_assessment");
		await act(async () => findButtonByText(document.body, "使用共享配置")?.click());
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
			expect.objectContaining({
				auxiliaryAi: expect.objectContaining({ sharedRoute, purposeRoutes: { notification_assessment: null } }),
			}),
		);
	});
	it("活动辅助路由的端点清空后在首个保存请求前报错", async () => {
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: savedNotificationSettings,
			providers: [
				{ ...savedNotificationProviders[0], baseUrl: "https://example.invalid", adapterId: "openai_compatible" },
			],
			auxiliaryAi: {
				sharedRoute: {
					preferred: { modelProviderId: "saved-text", modelId: null, reasoning: "kanban_default" },
					fallback: null,
				},
				purposeRoutes: {},
				systemPrompts: {},
			},
		});
		await renderSettings();
		await selectValue("Provider 类型", "language_model");
		await selectValue("编辑语言模型 provider", "0");
		await changeInput("Base URL", "", "语言模型");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("saved-text 缺少 Base URL");
	});
	it("修改预设草稿的 ID 时保留既有共享首选", async () => {
		const sharedRoute = {
			preferred: { modelProviderId: "minimax", modelId: null, reasoning: "kanban_default" },
			fallback: null,
		};
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: savedNotificationSettings,
			providers: [],
			auxiliaryAi: { sharedRoute, purposeRoutes: {}, systemPrompts: {} },
			providerPresets: [{ id: "minimax", name: "MiniMax", baseUrl: "https://fixture.invalid/v1", models: [] }],
		});
		await renderSettings();
		await selectValue("Provider 类型", "language_model");
		const preset = Array.from(document.querySelectorAll("label"))
			.find((label) => label.textContent?.startsWith("Provider 预设"))
			?.querySelector("select");
		if (!preset) throw new Error("Provider preset select missing");
		await act(async () => {
			preset.value = "minimax";
			preset.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => findButtonByText(document.body, "添加语言模型 Provider")?.click());
		await changeInput("Provider ID", "minimax-second", "语言模型");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({ profile: expect.objectContaining({ modelProviderId: "minimax-second" }) }),
		);
		expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
	});
	it("添加 Provider 的自动 id 避开悬空绑定引用的 id，历史 not_found 绑定不会被误判为新引入而锁死保存", async () => {
		const onOpenChange = vi.fn();
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: {
				...savedNotificationSettings,
				notificationAssessmentBinding: { modelProviderId: "provider-3", modelId: "text-model" },
			},
			providers: savedNotificationProviders,
		});
		await renderSettings(true, onOpenChange);
		await selectValue("Provider 类型", "speech");
		await act(async () => findButtonByText(document.body, "添加TTS Provider")?.click());
		const providerEditor = document.querySelector('select[aria-label="编辑TTS provider"]')?.closest("fieldset");
		const providerIdInput = Array.from(providerEditor?.querySelectorAll("label") ?? [])
			.find((label) => label.textContent?.trim().startsWith("Provider ID"))
			?.querySelector("input");
		expect(providerIdInput?.value).toBe("provider-4");
		await changeInput("延期兜底", "35");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
			expect.objectContaining({ fallbackAfterMinutes: 35 }),
		);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
	it("隐藏的历史起名绑定不阻止清空 Provider Base URL，且保存其它字段时保留历史绑定", async () => {
		const onOpenChange = vi.fn();
		const legacyBinding = { modelProviderId: "saved-text", modelId: "legacy-name-model" };
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: { ...savedNotificationSettings, taskNameSuggestionBinding: legacyBinding },
			providers: [
				{ ...savedNotificationProviders[0], baseUrl: "https://example.invalid" },
				savedNotificationProviders[1],
			],
		});
		await renderSettings(true, onOpenChange);
		expect(document.querySelector("#notification-intelligence-selection-4-taskNameSuggestionBinding")).toBeNull();
		await changeInput("Base URL", "", "语言模型");
		await changeInput("延期兜底", "25");
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({
				profile: expect.objectContaining({ modelProviderId: "saved-text", baseUrl: undefined }),
			}),
		);
		expect(notificationSettingsMocks.saveSettings).toHaveBeenCalledWith(
			expect.objectContaining({ taskNameSuggestionBinding: legacyBinding, fallbackAfterMinutes: 25 }),
		);
		expect(document.body.textContent).not.toContain("「任务起名」绑定的 provider");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
	it.each(["notificationAssessmentBinding", "independentTaskCreationDraftGenerationBinding"] as const)(
		"清空被活动用途 %s 引用的 Provider Base URL 时，Save 在写入前拒绝，一个请求都不发",
		async (bindingKey) => {
			const onOpenChange = vi.fn();
			notificationSettingsMocks.getSettings.mockResolvedValue({
				settings: {
					...savedNotificationSettings,
					[bindingKey]: { modelProviderId: "saved-text", modelId: "text-model" },
				},
				providers: [
					{ ...savedNotificationProviders[0], baseUrl: "https://example.invalid" },
					savedNotificationProviders[1],
				],
			});
			await renderSettings(true, onOpenChange);
			await selectValue("Provider 类型", "language_model");
			await selectValue("编辑语言模型 provider", "0");
			await changeInput("Base URL", "", "语言模型");
			const purpose = bindingKey === "notificationAssessmentBinding" ? "通知判断与摘要" : "分出独立任务草稿";
			expect(document.body.textContent).toContain(`「${purpose}」绑定的 provider saved-text 缺少 Base URL`);
			await act(async () => findButtonByText(document.body, "Save")?.click());
			expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
			expect(notificationSettingsMocks.saveSettings).not.toHaveBeenCalled();
			expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
			expect(onOpenChange).not.toHaveBeenCalled();
			expect(document.body.textContent).toContain("保存未完成");
		},
	);
	it.each([{ metaKey: true }, { ctrlKey: true }])(
		"Agent 行上的提交组合键只保存当前选择，不触发本地选择",
		async (modifier) => {
			const onOpenChange = vi.fn();
			await renderSettings(true, onOpenChange);
			await changeInput("延期兜底", "15");
			const claudeRow = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]')).find((element) =>
				element.textContent?.includes("Claude Code"),
			);
			if (!claudeRow) throw new Error("缺少 Claude Code Agent 行");
			await act(async () => {
				claudeRow.dispatchEvent(
					new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...modifier }),
				);
			});
			expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(expect.objectContaining({ selectedAgentId: "cline" }));
			expect(claudeRow.querySelector(".lucide-circle-dot")).toBeNull();
			expect(onOpenChange).toHaveBeenCalledWith(false);
		},
	);
	it("两种提交组合键保存设置，失败保留密钥草稿，重试后才关闭", async () => {
		const onOpenChange = vi.fn();
		await renderSettings(true, onOpenChange);
		await selectValue("Provider 类型", "speech");
		await startReplacingSavedKey();
		await changeInput("API Key", "test-only-retry");
		notificationSettingsMocks.saveProvider.mockRejectedValueOnce(new Error("系统钥匙串不可用"));
		const pressSubmit = async (options: KeyboardEventInit) => {
			await act(async () =>
				document
					.querySelector('input[type="password"]')!
					.dispatchEvent(
						new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...options }),
					),
			);
		};
		await pressSubmit({ metaKey: true });
		await confirmOverwrite();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("保存未完成，草稿已保留");
		expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("test-only-retry");
		await pressSubmit({ ctrlKey: true });
		await confirmOverwrite();
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("浏览器音色在 Cancel 时保留原值，且仅在统一 Save 后写入", async () => {
		localStorage.setItem("kanban-notification-browser-voice-uri", "voice-original");
		notificationSettingsMocks.getSettings.mockResolvedValue({
			settings: { ...savedNotificationSettings, speechProvider: "browser", notificationSpeechBinding: null },
			providers: savedNotificationProviders,
		});
		await renderSettings();
		const voiceSelect = document.querySelector<HTMLSelectElement>("#notification-intelligence-selection-8");
		if (!voiceSelect) throw new Error("缺少浏览器音色选项");
		await act(async () => {
			voiceSelect.value = "";
			voiceSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(localStorage.getItem("kanban-notification-browser-voice-uri")).toBe("voice-original");
		await renderSettings(false);
		await renderSettings();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(true);
		const reopenedSelect = document.querySelector<HTMLSelectElement>("#notification-intelligence-selection-8");
		if (!reopenedSelect) throw new Error("缺少浏览器音色选项");
		await act(async () => {
			reopenedSelect.value = "";
			reopenedSelect.dispatchEvent(new Event("change", { bubbles: true }));
		});
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(localStorage.getItem("kanban-notification-browser-voice-uri")).toBe("");
	});
	it("通知部分已保存但整体保存失败时，仍允许点击 Save 重试", async () => {
		const onOpenChange = vi.fn();
		await renderSettings(true, onOpenChange);
		await selectValue("Provider 类型", "speech");
		await startReplacingSavedKey();
		await changeInput("API Key", "test-only-partial-save");
		useRuntimeConfigSaveMock.mockResolvedValueOnce(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		await confirmOverwrite();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it.each(["settings_readable", "interaction_not_allowed", "unknown"] as const)(
		"后台会话类型仅展示，宿主钥匙串状态 %s 仅明确拒绝时提示",
		async (loginKeychain) => {
			const host: NonNullable<AgentSessionPtyHostDiagnostics["generations"][number]["hostStatus"]> = {
				hostProcessId: 42,
				hostStartedAtEpochMs: 1,
				hostProcessInstanceId: null,
				hostBuildIdentity: "old",
				hostLifecycleState: "retiring_when_drained",
				controllerProcessId: 40,
				hostedSessions: [],
			};
			const generation: AgentSessionPtyHostDiagnostics["generations"][number] = {
				socketPath: "old.sock",
				observationSource: "readonly_host_query",
				readiness: "ready",
				failureMessage: null,
				hostStatus: host,
			};
			ptyHostDiagnosticsMock.data = {
				reportGeneratedAtEpochMs: 1,
				runtimeIdentity: { runtimeHomeDirectoryPath: "/isolated", runtimePort: 3484 },
				runtimeProcessId: 40,
				runtimeProcessStartTimeText: null,
				runtimeProcessStatus: "running",
				startupDecision: {
					agentSessionPtyHostModeEnabled: true,
					canAdoptExistingHostedSessions: true,
					disabledReason: null,
					enablementPreferenceSource: "default_enabled",
					effectiveStartupIntent: "enabled",
					persistentPreference: null,
					environmentOverride: null,
				},
				configurationReadError: null,
				configuredPersistentPreference: null,
				configuredPreferenceSource: "default_enabled",
				currentGenerationSocketPath: "current.sock",
				nextReadOnlyHostProbeAtEpochMs: null,
				recoveryProgress: null,
				nonPtyAgentSessionsPreventingContinuity: [],
				pendingHostedSessionSpawnOwnership: [],
				newSessionHostingMode: "independent_host",
				runtimePtySessions: [],
				macOSLoginSession: { manager: "Background", loginKeychain: "settings_readable" },
				generations: [
					{
						...generation,
						socketPath: "previous.sock",
						hostStatus: {
							...host,
							hostProcessId: 41,
							macOSLoginSession: { manager: "Background", loginKeychain },
						},
					},
					generation,
				],
			};
			await renderSettings();
			const diagnostics = document.querySelector(
				'[data-verification-anchor="runtime-settings-pty-host-diagnostics"]',
			);
			expect(diagnostics?.textContent).toContain("运行时的 macOS 会话类型为 Background");
			expect(diagnostics?.textContent).toContain("PTY 宿主 PID 41 的 macOS 会话类型为 Background");
			expect(diagnostics?.textContent).not.toContain("PID 42");
			if (loginKeychain === "interaction_not_allowed") {
				expect(diagnostics?.textContent).toContain("PTY 宿主 PID 41 的登录钥匙串不允许交互");
				expect(diagnostics?.textContent).not.toContain("运行时的登录钥匙串不允许交互");
			} else {
				expect(diagnostics?.textContent).not.toContain("登录钥匙串");
				expect(diagnostics?.querySelector(".text-status-orange")).toBeNull();
			}
		},
	);

	it("热接管开关保存持久选择并提示下次启动生效，其他设置保存不补写缺省偏好", async () => {
		const onOpenChange = vi.fn();
		await renderSettings(true, onOpenChange);
		const toggle = findButtonByAriaLabel(document.body, "默认启用会话热接管");
		expect(toggle?.getAttribute("aria-checked")).toBe("true");
		expect(document.body.textContent).toContain("保存后在下次 runtime 启动时生效");
		await act(async () => toggle?.click());
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({ agentSessionPtyHostEnablementPreference: "disabled" }),
		);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("does not render support actions inside settings", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		expect(findButtonByText(document.body, "Send feedback")).toBeNull();
		expect(findButtonByText(document.body, "Report issue")).toBeNull();
	});

	it("calls the layout reset callback when reset layout is clicked", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const resetButton = findButtonByText(document.body, "Reset layout");
		expect(resetButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			resetButton?.click();
		});

		expect(resetLayoutCustomizationsMock).toHaveBeenCalledTimes(1);
	});

	// 行内开关定位：先按文案找到该行的 <span> label，再取同一行里的 Radix Switch（role="switch"）。
	function findSwitchByRowLabel(rootEl: ParentNode, labelText: string): HTMLButtonElement | null {
		const label = Array.from(rootEl.querySelectorAll("span")).find((el) => el.textContent?.trim() === labelText);
		const row = label?.closest("div");
		return (row?.querySelector('button[role="switch"]') as HTMLButtonElement | null) ?? null;
	}

	it("saves the new-task plan mode default switch", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const defaultPlanModeSwitch = findSwitchByRowLabel(document.body, "Start new tasks in plan mode by default");
		const saveButton = findButtonByText(document.body, "Save");
		expect(defaultPlanModeSwitch).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton).toBeInstanceOf(HTMLButtonElement);

		await act(async () => {
			defaultPlanModeSwitch?.click();
		});
		await act(async () => {
			saveButton?.click();
		});

		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			// 设置对话框不碰跨 origin 共享的那组界面偏好（它们由各自的控件经外部 store 写），
			// 所以这里刻意只断言它改动的那个字段。
			expect.objectContaining({
				newTaskStartInPlanModeByDefault: false,
			}),
		);
		expect(handleOpenChange).toHaveBeenCalledWith(false);
	});

	it("disables the notification sound switch when ready-for-review notifications are off", async () => {
		// savedClineOauthConfig 关着 readyForReviewNotificationsEnabled → 「Play a sound」应随父开关置灰。
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={() => {}}
				/>,
			);
		});

		const reviewSwitch = findSwitchByRowLabel(document.body, "Notify when a task is ready for review");
		const soundSwitch = findSwitchByRowLabel(document.body, "Play a sound");
		expect(reviewSwitch).toBeInstanceOf(HTMLButtonElement);
		expect(soundSwitch).toBeInstanceOf(HTMLButtonElement);
		expect(soundSwitch?.disabled).toBe(true);
	});

	it("enables the notification sound switch when ready-for-review notifications are on", async () => {
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={
						{
							...savedClineOauthConfig,
							readyForReviewNotificationsEnabled: true,
							notificationSoundEnabled: true,
						} as unknown as RuntimeConfigResponse
					}
					onOpenChange={() => {}}
				/>,
			);
		});

		const soundSwitch = findSwitchByRowLabel(document.body, "Play a sound");
		expect(soundSwitch).toBeInstanceOf(HTMLButtonElement);
		expect(soundSwitch?.disabled).toBe(false);
	});

	it("enables save on theme change and reverts preview on cancel", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const saveButton = findButtonByText(document.body, "Save");
		const cancelButton = findButtonByText(document.body, "Cancel");
		const themeSelectTrigger = findButtonByAriaLabel(document.body, "Theme");

		expect(saveButton).toBeInstanceOf(HTMLButtonElement);
		expect(cancelButton).toBeInstanceOf(HTMLButtonElement);
		expect(themeSelectTrigger).toBeInstanceOf(HTMLButtonElement);
		expect(saveButton?.disabled).toBe(true);
		expect(themeSelectTrigger?.className).toContain("cursor-pointer");
		expect(themeSelectTrigger?.parentElement?.parentElement?.className).toContain("w-1/2");

		// The mock Radix Select renders items as buttons with role="option".
		// Click the Graphite option to trigger onValueChange.
		const graphiteOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
			el.textContent?.includes("Graphite"),
		) as HTMLElement | undefined;
		expect(graphiteOption).toBeTruthy();
		await act(async () => {
			graphiteOption?.click();
		});

		expect(document.documentElement.getAttribute("data-theme")).toBe("graphite");
		expect(saveButton?.disabled).toBe(false);
		expect(window.localStorage.getItem("kanban.theme")).toBeNull();

		await act(async () => {
			cancelButton?.click();
		});

		expect(handleOpenChange).toHaveBeenCalledWith(false);
		expect(window.localStorage.getItem("kanban.theme")).toBeNull();
		expect(document.documentElement.getAttribute("data-theme")).toBeNull();
	});

	it("persists theme selection only after clicking save", async () => {
		const handleOpenChange = vi.fn();
		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={savedClineOauthConfig}
					onOpenChange={handleOpenChange}
				/>,
			);
		});

		const saveButton = findButtonByText(document.body, "Save");

		expect(saveButton).toBeInstanceOf(HTMLButtonElement);

		// Click the Graphite option to trigger onValueChange.
		const graphiteOption = Array.from(document.querySelectorAll('[role="option"]')).find((el) =>
			el.textContent?.includes("Graphite"),
		) as HTMLElement | undefined;
		expect(graphiteOption).toBeTruthy();
		await act(async () => {
			graphiteOption?.click();
		});

		expect(window.localStorage.getItem("kanban.theme")).toBeNull();

		await act(async () => {
			saveButton?.click();
		});

		expect(handleOpenChange).toHaveBeenCalledWith(false);
		expect(window.localStorage.getItem("kanban.theme")).toBe("graphite");
		expect(document.documentElement.getAttribute("data-theme")).toBe("graphite");
	});

	it("renders native brand icons on agent rows and places Antigravity in the configured settings order", async () => {
		const configWithMultipleAgents = {
			...savedClineOauthConfig,
			agents: [
				{
					id: "droid",
					label: "Factory Droid",
					binary: "droid",
					command: "droid",
					installed: true,
				},
				{
					id: "antigravity",
					label: "Google Antigravity",
					binary: "agy",
					command: "agy",
					installed: true,
				},
				{
					id: "omp",
					label: "Oh My Pi (omp)",
					binary: "omp",
					command: "omp",
					installed: true,
				},
			],
		} as unknown as RuntimeConfigResponse;

		await act(async () => {
			root.render(
				<RuntimeSettingsDialog
					open={true}
					workspaceId={"workspace-1"}
					initialConfig={configWithMultipleAgents}
					onOpenChange={() => {}}
				/>,
			);
		});

		const agentRows = Array.from(document.querySelectorAll<HTMLElement>('[role="button"]'));
		const ompIndex = agentRows.findIndex((row) => row.textContent?.includes("Oh My Pi (omp)"));
		const antigravityIndex = agentRows.findIndex((row) => row.textContent?.includes("Google Antigravity"));
		const droidIndex = agentRows.findIndex((row) => row.textContent?.includes("Factory Droid"));
		expect(ompIndex).toBeGreaterThanOrEqual(0);
		expect(antigravityIndex).toBeGreaterThan(ompIndex);
		expect(droidIndex).toBeGreaterThan(antigravityIndex);

		for (const rowIndex of [ompIndex, antigravityIndex, droidIndex]) {
			const row = agentRows[rowIndex];
			const brandSvgs = Array.from(row?.querySelectorAll("svg") ?? []).filter(
				(svg) => !(svg.getAttribute("class") ?? "").includes("lucide-"),
			);
			expect(brandSvgs).toHaveLength(1);
			expect(row?.querySelector("svg.lucide-bot")).toBeNull();
		}
	});

	it("Idle Auto-Compaction 默认 off / 250K / 6m，修改后在保存载荷中持久化并标注 Claude Code 为原生托管", async () => {
		await renderSettings();
		expect(document.body.textContent).toContain("Native Idle Compaction (skipped by Kanban)");

		const modeSelect = document.querySelector<HTMLSelectElement>('select[aria-label="Idle auto-compaction mode"]');
		expect(modeSelect?.value).toBe("off");
		const minTokensInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="Idle auto-compaction minimum context tokens"]',
		);
		expect(minTokensInput?.value).toBe("250000");

		expect(minTokensInput?.disabled).toBe(false);
		await changeInput("Min context tokens", "280000");
		await changeInput("Conservative minimum tokens", "390000");
		await selectValue("Idle auto-compaction mode", "dry_run");
		const agyMinTokensInput = document.querySelector<HTMLInputElement>(
			'input[aria-label="Antigravity idle auto-compaction minimum context tokens"]',
		);
		expect(agyMinTokensInput).not.toBeNull();
		await act(async () => {
			if (!agyMinTokensInput) return;
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(agyMinTokensInput, "320000");
			agyMinTokensInput.dispatchEvent(new Event("input", { bubbles: true }));
			agyMinTokensInput.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);

		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(useRuntimeConfigSaveMock).toHaveBeenCalledWith(
			expect.objectContaining({
				idleContextCompaction: expect.objectContaining({
					mode: "dry_run",
					defaultMinContextTokens: 280_000,
					conservativeMinContextTokens: 390_000,
					leadTimeBeforeExpiryMinutes: 6,
					harnessOverrides: expect.objectContaining({
						antigravity: expect.objectContaining({
							enabled: true,
							minContextTokens: 320_000,
							idleMinutesOverride: null,
						}),
					}),
				}),
			}),
		);
	});
});
