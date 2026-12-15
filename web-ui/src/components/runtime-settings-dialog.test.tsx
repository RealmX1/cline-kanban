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
	previewSpeech: vi.fn(),
}));
vi.mock("@/runtime/notification-intelligence-query", () => ({
	notificationIntelligenceClient: () => ({
		getSettings: { query: notificationSettingsMocks.getSettings },
		saveProvider: { mutate: notificationSettingsMocks.saveProvider },
		saveSettings: { mutate: notificationSettingsMocks.saveSettings },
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

vi.mock("@runtime-shortcuts", () => ({
	areRuntimeProjectShortcutsEqual: vi.fn(() => true),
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
		notificationSettingsMocks.saveProvider.mockResolvedValue({ ok: true });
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
	async function selectValue(label: string, value: string) {
		const select = document.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`);
		if (!select) throw new Error(`找不到选项 ${label}`);
		await act(async () => {
			select.value = value;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
	}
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
		await changeInput("API Key", "test-language-only", "语言模型");
		await selectValue("Provider 类型", "speech");
		expect(Array.from(providerSelect("TTS")?.options ?? []).map((option) => option.textContent)).toEqual([
			"我的语音服务 · saved-tts",
		]);
		await act(async () => findButtonByText(document.body, "添加TTS Provider")?.click());
		await changeInput("显示名称", "独立的语音服务", "TTS");
		await changeInput("API Key", "test-speech-only", "TTS");
		const speechProtocol = Array.from(
			providerSelect("TTS")?.closest("fieldset")?.querySelectorAll("select") ?? [],
		).find((select) => select.value === "deepinfra");
		expect(Array.from(speechProtocol?.options ?? []).map((option) => option.value)).toEqual(["deepinfra", "alibaba"]);
		await selectValue("Provider 类型", "language_model");
		expect(providerSelect("语言模型")?.value).toBe("2");
		expect(providerSelect("语言模型")?.closest("fieldset")?.querySelector('input[type="password"]')).toHaveProperty(
			"value",
			"test-language-only",
		);
		const allIds = Array.from(document.querySelectorAll("[id]")).map((element) => element.id);
		expect(new Set(allIds).size).toBe(allIds.length);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({
				profile: expect.objectContaining({ providerProtocol: "openai_compatible", displayName: "独立的语言服务" }),
				apiKey: "test-language-only",
			}),
		);
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({
				profile: expect.objectContaining({ providerProtocol: "deepinfra", displayName: "独立的语音服务" }),
				apiKey: "test-speech-only",
			}),
		);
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
		await changeInput("API Key", "test-only-replacement");
		await selectValue("Provider 类型", "language_model");
		await selectValue("编辑语言模型 provider", "0");
		await changeInput("显示名称", "新的文本服务名称");
		await selectValue("Provider 类型", "speech");
		await selectValue("编辑TTS provider", "1");
		expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("test-only-replacement");
		const language = document.querySelector<HTMLSelectElement>("#notification-intelligence-selection-5");
		if (!language) throw new Error("缺少语言选择");
		await act(async () => {
			language.value = "en-US";
			language.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(notificationSettingsMocks.saveProvider).not.toHaveBeenCalled();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(2);
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledWith(
			expect.objectContaining({ apiKey: "test-only-replacement" }),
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
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(useRuntimeConfigSaveMock).not.toHaveBeenCalled();
		expect(document.body.textContent).toContain("保存未完成，草稿已保留");
		expect(document.querySelector<HTMLInputElement>('input[type="password"]')?.value).toBe("test-only-retry");
		await pressSubmit({ ctrlKey: true });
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
		await changeInput("API Key", "test-only-partial-save");
		useRuntimeConfigSaveMock.mockResolvedValueOnce(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(findButtonByText(document.body, "Save")?.disabled).toBe(false);
		await act(async () => findButtonByText(document.body, "Save")?.click());
		expect(notificationSettingsMocks.saveProvider).toHaveBeenCalledTimes(1);
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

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

		await selectValue("Idle auto-compaction mode", "dry_run");
		await changeInput("Min context tokens", "280000");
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
