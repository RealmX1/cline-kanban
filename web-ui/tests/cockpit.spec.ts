import { expect, type Page, test } from "@playwright/test";
import { fulfillIsolatedRuntimeTrpcRequest, readIsolatedRuntimeTrpcRequest } from "./isolated-runtime-trpc-route";

const id = "a".repeat(32);
const item = {
	itemId: id,
	occurrenceId: id,
	revision: id,
	handlingVersion: id,
	section: "pending",
	workspaceId: "studio",
	taskId: "book",
	headline: "这本画册使用哪种纸张？",
	source: "native",
	sourceStatus: "等待回答",
	waitingOn: "你",
	capabilities: [],
	evidence: [{ partId: "proof", label: "依据", text: "两种纸张均已打样" }],
	deliveryOutcome: "not_applicable",
	href: `/?view=cockpit&item=${id}&occ=${id}&rev=${id}`,
	orderedQuestions: [],
	observedAt: 100,
	detectedAt: null,
	earliestSignAt: null,
};
const notice = {
	...item,
	itemId: "b".repeat(32),
	source: "monitor",
	section: "notice",
	headline: "样本确认缺回执",
	waitingOn: null,
	deliveryOutcome: "unknown",
	href: `/?view=cockpit&item=${"b".repeat(32)}&occ=${id}&rev=${id}`,
};
async function isolated(page: Page, actions = false) {
	let receipt: Record<string, unknown> | undefined;
	const calls: string[] = [];
	await page.routeWebSocket("**/*", () => {});
	await page.route("**/api/**", async (route) => {
		if (!route.request().url().includes("/api/trpc/")) {
			await route.fulfill({ json: { required: false } });
			return;
		}
		const req = readIsolatedRuntimeTrpcRequest(route);
		const responses = req.calls.map(({ procedure, input }) => {
			calls.push(procedure);
			if (actions && procedure === "cockpit.handleItem") {
				receipt = input;
				return { result: { data: { result: "recorded" } } };
			}
			if (actions && procedure === "cockpit.getItem")
				return {
					result: {
						data: {
							...item,
							questionId: "question",
							capabilities: receipt ? [] : ["answer", "comment", "hold"],
							handling: receipt ? "已从驾驶舱回答" : null,
							orderedQuestions: [
								{
									decisionQuestionId: "paper",
									questionMarkdown: "纸张",
									selectionMode: "single",
									allowsFreeformAnswer: false,
									options: [{ optionId: "matte", label: "哑光纸" }],
								},
								{
									decisionQuestionId: "size",
									questionMarkdown: "开本",
									selectionMode: "single",
									allowsFreeformAnswer: true,
									options: [],
								},
							],
						},
					},
				};
			const section = input.section ?? "pending";
			const rows = [item, notice].filter((r) => r.section === section);
			const data =
				procedure === "cockpit.listItems"
					? {
							counts: { pending: 1, held: 0, notice: 1, handled: 0, review: 0 },
							section,
							rows,
							complete: true,
							sources: [],
							projects: ["studio"],
							offset: 0,
							nextOffset: null,
							protocol: 1,
							version: id,
						}
					: procedure === "cockpit.getItem"
						? ([item, notice].find(
								(r) =>
									r.itemId === input.itemId &&
									r.revision === input.revision &&
									r.occurrenceId === input.occurrenceId,
							) ?? null)
						: procedure.endsWith("issueKanbanWebUiPageLoadRequestOriginNonce")
							? { kanbanWebUiPageLoadIssuedRequestOriginNonce: "isolated" }
							: {};
			return { result: { data } };
		});
		await fulfillIsolatedRuntimeTrpcRequest(route, req.isBatch, responses);
	});
	return calls;
}
for (const width of [320, 390, 768, 1024, 1366]) {
	test(`${width}px 原生页、单件定位与告知`, async ({ page }) => {
		const calls = await isolated(page);
		const height = width === 320 ? 568 : width === 390 ? 844 : width === 768 ? 1024 : 768;
		await page.setViewportSize({ width, height });
		await page.goto("/?view=cockpit");
		await expect(page.getByRole("heading", { name: item.headline })).toBeVisible();
		const proof = page.getByText("两种纸张均已打样");
		await expect(proof).toBeInViewport({ ratio: 1 });
		expect(await page.locator("body").evaluate((e) => e.scrollWidth)).toBeLessThanOrEqual(width);
		if (width <= 768) {
			await expect(page.getByRole("navigation")).toHaveCount(0);
			await page.getByRole("button", { name: "清单", exact: true }).click();
		}
		await page.getByRole("button", { name: /告知/ }).click();
		if (width <= 768) await page.getByRole("button", { name: /样本确认/ }).click();
		await expect(page.locator("article").getByText("结果未知 · 请勿重发")).toBeVisible();
		await expect(page.getByRole("button", { name: /^(立即|再次|尝试)?重发/ })).toHaveCount(0);
		await page.reload();
		await expect(page.getByRole("heading", { name: notice.headline })).toBeVisible();
		expect(calls.some((p) => /quota|usage/i.test(p))).toBe(false);
	});
}
test("失效深链不自动改成第一件", async ({ page }) => {
	await isolated(page);
	await page.goto(item.href.replace(`rev=${id}`, `rev=${"d".repeat(32)}`));
	await expect(page.getByRole("alert")).toContainText("原位置不可用");
	await expect(page.getByRole("article")).toHaveCount(0);
});

test("手机逐问作答只提交一次完整答卷，刷新仍可看到处理结果", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const calls = await isolated(page, true);
	await page.goto("/?view=cockpit");
	const submit = page.getByRole("button", { name: "提交回答" });
	await page.getByLabel("哑光纸").check();
	await expect(submit).toBeDisabled();
	await page.getByRole("textbox", { name: "第 2 问回答" }).fill("十六开");
	await submit.click();
	await expect(page.getByText("已从驾驶舱回答")).toBeVisible();
	await page.reload();
	await expect(page.getByText("已从驾驶舱回答")).toBeVisible();
	expect(calls.filter((c) => c === "cockpit.handleItem")).toHaveLength(1);
});
