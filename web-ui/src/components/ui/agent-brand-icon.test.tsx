import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { resolveAgentIdForProviderKey } from "@/components/agent-visual";
import { AgentBrandIcon, resolveAgentDisplayName, resolveAgentShortName } from "@/components/ui/agent-brand-icon";
import { DiscordIcon, getNotificationChannelVisual, SlackIcon } from "@/components/ui/external-service-brand-icons";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("AgentBrandIcon & provider key resolver", () => {
	let container: HTMLDivElement;
	let root: Root;
	let previousActEnvironment: boolean | undefined;

	beforeEach(() => {
		previousActEnvironment = (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT;
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
		container = document.createElement("div");
		document.body.appendChild(container);
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		if (previousActEnvironment === undefined) {
			delete (globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
		} else {
			(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
				previousActEnvironment;
		}
	});

	it("normalizes provider keys and token usage prefixes to RuntimeAgentId", () => {
		expect(resolveAgentIdForProviderKey("claude")).toBe("claude");
		expect(resolveAgentIdForProviderKey("anthropic")).toBe("claude");
		expect(resolveAgentIdForProviderKey("openai")).toBe("codex");
		expect(resolveAgentIdForProviderKey("kimi-code")).toBe("kimi");
		expect(resolveAgentIdForProviderKey("kimi-custom")).toBe("kimi");
		expect(resolveAgentIdForProviderKey("kimi-custom:moonshot")).toBe("kimi");
		expect(resolveAgentIdForProviderKey("/opt/homebrew/bin/claude")).toBe("claude");
		expect(resolveAgentIdForProviderKey("/usr/local/bin/agy")).toBe("antigravity");
		expect(resolveAgentIdForProviderKey("omp:anthropic")).toBe("omp");
		expect(resolveAgentIdForProviderKey("antigravity")).toBe("antigravity");
		expect(resolveAgentIdForProviderKey("  AGY ")).toBe("antigravity");
		expect(resolveAgentIdForProviderKey("unknown-vendor")).toBeNull();
		expect(resolveAgentIdForProviderKey(null)).toBeNull();
	});

	it("resolves friendly display and short names without exposing raw lowercase agentIds", () => {
		expect(resolveAgentDisplayName("claude")).toBe("Claude Code");
		expect(resolveAgentDisplayName("codex")).toBe("OpenAI Codex");
		expect(resolveAgentDisplayName("antigravity")).toBe("Google Antigravity");
		expect(resolveAgentDisplayName("cline")).toBe("Cline");
		expect(resolveAgentDisplayName("anthropic")).toBe("Claude Code");
		expect(resolveAgentShortName("antigravity")).toBe("Antigravity");
		expect(resolveAgentShortName("kimi")).toBe("Kimi");
	});

	it("renders brand SVG with muted state, badge, and aria-label", async () => {
		await act(async () => {
			root.render(
				<TooltipProvider>
					<AgentBrandIcon
						agentId="anthropic"
						size={14}
						muted
						aria-label="Claude Code"
						badge={<span data-testid="test-badge" />}
					/>
				</TooltipProvider>,
			);
		});

		const wrapper = container.querySelector('[data-agent-brand-icon="claude"]');
		expect(wrapper).not.toBeNull();
		expect(wrapper?.getAttribute("role")).toBe("img");
		expect(wrapper?.getAttribute("aria-label")).toBe("Claude Code");
		expect(wrapper?.className).toContain("opacity-55");
		expect(container.querySelector('[data-testid="test-badge"]')).not.toBeNull();
		expect(container.querySelector("svg")).not.toBeNull();
	});

	it("maps webhook kinds to Discord, Slack, and generic Webhook visuals", async () => {
		const discord = getNotificationChannelVisual("discord_webhook");
		const slack = getNotificationChannelVisual("slack_webhook");
		const generic = getNotificationChannelVisual("generic_webhook");

		expect(discord.Icon).toBe(DiscordIcon);
		expect(discord.label).toBe("Discord");
		expect(slack.Icon).toBe(SlackIcon);
		expect(slack.label).toBe("Slack");
		expect(generic.label).toBe("Webhook");

		await act(async () => {
			root.render(
				<>
					<discord.Icon size={14} className={discord.className} />
					<slack.Icon size={14} className={slack.className} />
				</>,
			);
		});
		const svgs = container.querySelectorAll("svg");
		expect(svgs).toHaveLength(2);
		for (const svg of svgs) {
			expect(svg.getAttribute("fill")).toBe("currentColor");
			expect(svg.getAttribute("aria-hidden")).toBe("true");
		}
	});
});
