import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { OpenWorkspaceButton } from "@/components/open-workspace-button";
import { getOpenTargetOptions } from "@/utils/open-targets";

describe("OpenWorkspaceButton", () => {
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

	it("renders open-target icons with CSS mask + currentColor instead of dark-only invert filter", async () => {
		const options = getOpenTargetOptions("mac");
		await act(async () => {
			root.render(
				<OpenWorkspaceButton
					options={options}
					selectedOptionId="vscode"
					disabled={false}
					loading={false}
					onOpen={() => {}}
					onSelectOption={() => {}}
				/>,
			);
		});

		expect(container.querySelector("img")).toBeNull();
		const vscodeIcon = container.querySelector<HTMLSpanElement>('[data-open-target-icon="vscode"]');
		expect(vscodeIcon).not.toBeNull();
		expect(vscodeIcon?.style.backgroundColor).toBe("currentcolor");
		expect(vscodeIcon?.style.filter).toBe("");
		expect(vscodeIcon?.style.opacity).toBe("");
		expect(vscodeIcon?.className).toContain("text-current");
		const vscodeMask = vscodeIcon?.style.maskImage || vscodeIcon?.style.webkitMaskImage;
		expect(vscodeMask).toContain("url(");

		await act(async () => {
			root.render(
				<OpenWorkspaceButton
					options={options}
					selectedOptionId="vscode-insiders"
					disabled={false}
					loading={false}
					onOpen={() => {}}
					onSelectOption={() => {}}
				/>,
			);
		});

		const insidersIcon = container.querySelector<HTMLSpanElement>('[data-open-target-icon="vscode-insiders"]');
		expect(insidersIcon).not.toBeNull();
		expect(insidersIcon?.className).toContain("text-status-cyan");
		const insidersMask = insidersIcon?.style.maskImage || insidersIcon?.style.webkitMaskImage;
		expect(insidersMask).toContain("url(");
		expect(insidersMask).not.toBe(vscodeMask);
	});

	it("preserves forced-colors visibility and light-theme cyan/orange contrast in globals.css", () => {
		const globalsCss = readFileSync(resolve(process.cwd(), "src/styles/globals.css"), "utf-8");
		expect(globalsCss).toMatch(
			/@media\s*\(forced-colors:\s*active\)[\s\S]*\[data-open-target-icon\][\s\S]*forced-color-adjust:\s*none[\s\S]*background-color:\s*ButtonText\s*!important/,
		);
		expect(globalsCss).toMatch(/\[data-theme="light"\][\s\S]*--color-status-cyan:\s*#0E7490/);
		expect(globalsCss).toMatch(/\[data-theme="light"\][\s\S]*--color-status-orange-fg:\s*#FFFFFF/);
	});
});
