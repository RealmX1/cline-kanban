import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InitiativeManagerDialog } from "@/components/initiative-manager-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { RuntimeInitiative } from "@/runtime/types";

const model = vi.hoisted(() => ({
	initiatives: [] as RuntimeInitiative[],
	isLoading: false,
	error: null,
	refresh: vi.fn(),
	createInitiative: vi.fn(),
	updateInitiative: vi.fn(),
	setInitiativeArchived: vi.fn(),
}));

vi.mock("@/hooks/use-initiatives", () => ({ useInitiatives: () => model }));

const initiative: RuntimeInitiative = {
	initiativeId: "11111111-1111-4111-8111-111111111111",
	title: "Existing",
	description: "Outcome",
	createdAt: 1,
	updatedAt: 1,
	archivedAt: null,
};

function changeControlValue(control: HTMLInputElement | HTMLTextAreaElement, value: string): void {
	const prototype = control instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
	if (!setter) throw new Error("Native value setter unavailable");
	setter.call(control, value);
	control.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("InitiativeManagerDialog", () => {
	let container: HTMLDivElement;
	let root: Root;

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
		model.initiatives = [];
		model.createInitiative.mockReset().mockResolvedValue(initiative);
		model.updateInitiative.mockReset().mockResolvedValue(initiative);
		model.setInitiativeArchived.mockReset().mockResolvedValue(initiative);
		act(() =>
			root.render(
				<TooltipProvider>
					<InitiativeManagerDialog />
				</TooltipProvider>,
			),
		);
		act(() => {
			container.querySelector<HTMLButtonElement>('button[aria-label="Manage initiatives"]')?.click();
		});
	});

	afterEach(async () => {
		act(() => root.unmount());
		// Radix FocusScope 在下一轮定时器派发卸载事件，须在当前 jsdom 环境销毁前完成。
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		container.remove();
	});

	it("创建时提交标题与目标描述", async () => {
		const titleInput = document.querySelector<HTMLInputElement>("input[maxlength='120']");
		const description = document.querySelector<HTMLTextAreaElement>("textarea[maxlength='4000']");
		expect(titleInput).not.toBeNull();
		expect(description).not.toBeNull();
		act(() => {
			if (titleInput) changeControlValue(titleInput, "New initiative");
			if (description) changeControlValue(description, "Desired result");
		});
		await act(async () => {
			[...document.querySelectorAll("button")].find((button) => button.textContent === "Create")?.click();
			await Promise.resolve();
		});
		expect(model.createInitiative).toHaveBeenCalledWith({
			initiativeId: expect.any(String),
			title: "New initiative",
			description: "Desired result",
		});
	});

	it("编辑与归档已有 Initiative", async () => {
		model.initiatives = [initiative];
		act(() =>
			root.render(
				<TooltipProvider>
					<InitiativeManagerDialog />
				</TooltipProvider>,
			),
		);
		act(() => {
			[...document.querySelectorAll("button")].find((button) => button.textContent === "Edit")?.click();
		});
		const titleInput = document.querySelector<HTMLInputElement>("input[maxlength='120']");
		act(() => {
			if (titleInput) changeControlValue(titleInput, "Renamed");
		});
		await act(async () => {
			[...document.querySelectorAll("button")].find((button) => button.textContent === "Save")?.click();
			await Promise.resolve();
		});
		expect(model.updateInitiative).toHaveBeenCalledWith({
			initiativeId: initiative.initiativeId,
			title: "Renamed",
			description: "Outcome",
		});
		await act(async () => {
			[...document.querySelectorAll("button")].find((button) => button.textContent === "Archive")?.click();
			await Promise.resolve();
		});
		expect(model.setInitiativeArchived).toHaveBeenCalledWith({
			initiativeId: initiative.initiativeId,
			isArchived: true,
		});
	});
});
