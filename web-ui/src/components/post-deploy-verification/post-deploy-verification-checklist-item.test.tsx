import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PostDeployVerificationChecklistItem } from "@/components/post-deploy-verification/post-deploy-verification-checklist-item";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimePostDeployVerificationChecklistItem } from "@/runtime/types";

function makeItem(
	overrides: Partial<RuntimePostDeployVerificationChecklistItem>,
): RuntimePostDeployVerificationChecklistItem {
	return {
		id: "item-1",
		label: "验证断言",
		source: "authored",
		kind: "guided_manual",
		checked: false,
		script: null,
		run: null,
		guidance: null,
		cleanup: { mode: "retain", assetsDir: null, manualSteps: [] },
		...overrides,
	};
}

describe("PostDeployVerificationChecklistItem", () => {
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

	it("renders distinct type icons for automated script, guided manual, and custom checklist items", async () => {
		const noop = vi.fn();
		await act(async () => {
			root.render(
				<TooltipProvider>
					<PostDeployVerificationChecklistItem
						item={makeItem({
							id: "script-1",
							kind: "automated_script",
							run: {
								status: "passed",
								startedAtIso: "2026-12-23T00:00:00.000Z",
								finishedAtIso: "2026-12-23T00:00:02.000Z",
								exitCode: 0,
								outputExcerpt: "ok",
							},
						})}
						interactive
						isCompleting={false}
						taskVerified={false}
						onToggle={noop}
						onRun={noop}
						onRemoveCustom={noop}
						onLocate={noop}
					/>
					<PostDeployVerificationChecklistItem
						item={makeItem({ id: "manual-1", kind: "guided_manual", source: "authored" })}
						interactive
						isCompleting={false}
						taskVerified={false}
						onToggle={noop}
						onRun={noop}
						onRemoveCustom={noop}
						onLocate={noop}
					/>
					<PostDeployVerificationChecklistItem
						item={makeItem({ id: "custom-1", kind: "guided_manual", source: "custom" })}
						interactive
						isCompleting={false}
						taskVerified={false}
						onToggle={noop}
						onRun={noop}
						onRemoveCustom={noop}
						onLocate={noop}
					/>
				</TooltipProvider>,
			);
		});

		expect(container.querySelector("svg.lucide-terminal")).not.toBeNull();
		expect(container.querySelector("svg.lucide-circle-check")).not.toBeNull();
		expect(container.querySelector("svg.lucide-eye")).not.toBeNull();
		expect(container.querySelector("svg.lucide-pencil")).not.toBeNull();
	});
});
