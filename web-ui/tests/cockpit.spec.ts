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
async function isolated(
	page: Page,
	{
		actions = false,
		missingInstanceId = false,
		superseded = false,
		snapshot = null,
		customQuestion,
		trial,
	}: {
		actions?: boolean;
		missingInstanceId?: boolean;
		superseded?: boolean;
		snapshot?: object | null;
		customQuestion?: object;
		trial?: object;
	} = {},
) {
	let receipt: Record<string, unknown> | undefined;
	const calls: string[] = [];
	await page.routeWebSocket("**/*", () => {});
	await page.route("**/api/**", async (route) => {
		if (!route.request().url().includes("/api/trpc/")) {
			await route.fulfill({ json: { required: false, authenticated: true } });
			return;
		}
		const req = readIsolatedRuntimeTrpcRequest(route);
		const responses = req.calls.map(({ procedure, input }) => {
			calls.push(procedure);
			if (procedure === "chiefTrial.status") return { result: { data: trial ?? null } };
			if (customQuestion && procedure === "cockpit.getItem")
				return {
					result: {
						data: {
							...item,
							source: "ask",
							questionId: "question",
							capabilities: ["answer", "hold", "returnQuestion", "noOpinion"],
							orderedQuestions: [customQuestion],
							comments: [],
							draft: null,
						},
					},
				};
			if (procedure === "cockpit.saveDraft") return { result: { data: true } };
			if (procedure.startsWith("chiefConversation."))
				return { result: { data: procedure === "chiefConversation.snapshot" ? snapshot : null } };
			if (actions && procedure === "cockpit.handleItem") {
				receipt = {
					...input,
					recordId: "synthetic-record",
					revision: input.expectedRevision,
					recordedAt: 200,
					result: superseded ? "superseded" : "recorded",
					handlingVersion: id,
					missingInstanceId: missingInstanceId || undefined,
				};
				return { result: { data: receipt } };
			}
			if (actions && procedure === "cockpit.listRecentHandlingRequests")
				return { result: { data: receipt ? [receipt] : [] } };
			if (actions && procedure === "cockpit.getItem")
				return {
					result: {
						data: {
							...item,
							questionId: "question",
							capabilities: receipt ? [] : ["answer", "comment", "hold"],
							handling:
								receipt?.kind === "answer"
									? superseded
										? "已由终端确答取代，原提交不能作为原话证据"
										: "已从驾驶舱回答"
									: null,
							section: receipt?.kind === "answer" ? "handled" : "pending",
							handlingVersion: superseded && receipt ? "c".repeat(32) : id,
							comments: receipt?.kind === "comment" ? [receipt] : [],
							missingInstanceId:
								!superseded && receipt?.kind === "answer" && missingInstanceId ? true : undefined,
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
							counts: {
								pending: 1,
								held: 0,
								notice: 1,
								handled: 0,
								review: 0,
								decisions: 0,
								materials: 0,
								conflicts: 0,
							},
							section,
							rows,
							complete: true,
							sources: [],
							projects: ["studio"],
							offset: 0,
							nextOffset: null,
							protocol: 1,
							version: id,
							generation: "initial",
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

test("已保存的评论只提示一次证据缺口，刷新后回执仍有提示", async ({ page }) => {
	await isolated(page, { actions: true, missingInstanceId: true });
	await page.goto("/?view=cockpit");
	await page.getByRole("button", { name: "评论整件事" }).click();
	await page.getByLabel("评论内容").fill("请保留纸样");
	await page.getByRole("button", { name: /保存评论/ }).click();
	await expect(page.getByText("请保留纸样")).toBeVisible();
	await expect(page.getByText("这条评论已记下，但不能作为原话证据", { exact: true })).toBeVisible();
	await expect(page.getByText("这次回答已记下，但不能作为原话证据")).toHaveCount(0);
	await page.reload();
	await page.getByRole("button", { name: "更多", exact: true }).click();
	await page.getByRole("button", { name: "数据来源、回执与标注" }).last().click();
	await page.getByText("近期操作回执").click();
	await expect(page.getByRole("link", { name: /评论.*缺少所属实例/ })).toBeVisible();
});

test("终端接替后，证据缺口只指原提交", async ({ page }) => {
	await isolated(page, { actions: true, missingInstanceId: true, superseded: true });
	await page.goto("/?view=cockpit");
	await page.getByLabel("哑光纸", { exact: true }).check();
	await page.getByRole("textbox", { name: "第 2 问回答" }).fill("十六开");
	await page.getByRole("button", { name: "提交回答" }).click();
	await expect(page.getByText("已由终端确答取代，原提交不能作为原话证据", { exact: true })).toBeVisible();
	await expect(page.getByText("这次回答已记下，但不能作为原话证据")).toHaveCount(0);
	await page.reload();
	await expect(page.getByText("已由终端确答取代，原提交不能作为原话证据", { exact: true })).toBeVisible();
});
for (const missing of [false, true])
	test(`手机完整答卷只交一次，刷新后仍可见${missing ? "证据缺口" : "处理结果"}`, async ({ page }) => {
		await page.setViewportSize({ width: 390, height: 844 });
		const calls = await isolated(page, { actions: true, missingInstanceId: missing });
		const warning = page.getByText("这次回答已记下，但不能作为原话证据", { exact: true });
		await page.goto("/?view=cockpit");
		const submit = page.getByRole("button", { name: "提交回答" });
		await page.getByLabel("哑光纸", { exact: true }).check();
		await expect(submit).toBeDisabled();
		await page.getByRole("textbox", { name: "第 2 问回答" }).fill("十六开");
		await submit.click();
		await expect(page.getByText("已从驾驶舱回答")).toBeVisible();
		await expect(warning).toHaveCount(missing ? 1 : 0);
		await page.reload();
		await expect(page.getByText("已从驾驶舱回答")).toBeVisible();
		await expect(warning).toHaveCount(missing ? 1 : 0);
		expect(calls.filter((c) => c === "cockpit.handleItem")).toHaveLength(1);
	});

test("手机核对原图、图上评论、前后对比和强关联", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 640 });
	let saved: Record<string, unknown> | undefined;
	const figure = { partId: "paper", label: "试印", text: "核实纸张", originalKind: "png" };
	const proof = {
		...item,
		section: "materials",
		source: "handback",
		headline: "校样已交回",
		capabilities: ["comment"],
		evidence: [figure],
		comparison: { before: "蓝色", after: "绿色", beforeRevision: "r1", afterRevision: "r2" },
		related: [{ itemId: notice.itemId, headline: "装帧核验", relation: "同一候选", href: notice.href }],
	};
	await page.routeWebSocket("**/*", () => {});
	await page.route("**/api/**", async (route) => {
		if (!route.request().url().includes("/api/trpc/")) {
			await route.fulfill({ json: { required: false, authenticated: true } });
			return;
		}
		const req = readIsolatedRuntimeTrpcRequest(route);
		const responses = req.calls.map(({ procedure, input }) => {
			let data: unknown =
				procedure.startsWith("chiefConversation.") || procedure === "chiefTrial.status"
					? null
					: { kanbanWebUiPageLoadIssuedRequestOriginNonce: "isolated" };
			if (procedure === "cockpit.listItems")
				data = {
					section: "materials",
					counts: {
						materials: 1,
						pending: 0,
						conflicts: 0,
						decisions: 0,
						review: 0,
						notice: 0,
						held: 0,
						handled: 0,
					},
					sources: [],
					rows: [proof],
					offset: 0,
					nextOffset: null,
					complete: true,
				};
			if (procedure === "cockpit.getItem") data = { ...proof, comments: saved ? [saved] : [] };
			if (procedure === "cockpit.getEvidence")
				data = {
					kind: "png",
					base64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
				};
			if (procedure === "cockpit.handleItem") {
				saved = { ...input, revision: id, recordId: "sample" };
				data = { ...saved, result: "recorded" };
			}
			return { result: { data } };
		});
		await fulfillIsolatedRuntimeTrpcRequest(route, req.isBatch, responses);
	});
	await page.goto(item.href);
	await page.getByText("前后对比").click();
	await expect(page.getByText("蓝色", { exact: true })).toBeVisible();
	await expect(page.getByRole("link", { name: "装帧核验" })).toHaveAttribute("href", notice.href);
	await page.getByRole("button", { name: "查看原件" }).click();
	const image = page.getByRole("img", { name: "核验原图" });
	await expect(image).toBeVisible();
	await image.click();
	await page.getByLabel("评论内容").fill("保留纸样");
	await page.getByRole("button", { name: /保存评论/ }).click();
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(page.getByRole("article").getByText("保留纸样", { exact: true })).toBeVisible();
	expect(saved).toMatchObject({
		kind: "comment",
		expectedRevision: id,
		partId: "paper",
		point: { x: expect.closeTo(0.5, 1), y: expect.closeTo(0.5, 1) },
	});
	expect(await page.locator("body").evaluate((e) => e.scrollWidth)).toBeLessThanOrEqual(320);
});

for (const [status, message] of [
	["ok", "暂无有依据的矛盾"],
	["unavailable", "已知矛盾暂不可读"],
	["uninitialized", "已知矛盾尚未接入"],
] as const) {
	test(`已知矛盾 · ${message}`, async ({ page }) => {
		await page.setViewportSize({ width: 320, height: 568 });
		await isolated(page);
		await page.route("**/api/trpc/**", async (route) => {
			const req = readIsolatedRuntimeTrpcRequest(route);
			if (!req.calls.every((call) => call.procedure === "cockpit.listItems")) return route.fallback();
			await fulfillIsolatedRuntimeTrpcRequest(
				route,
				req.isBatch,
				req.calls.map(({ input }) => ({
					result: {
						data: {
							section: input.section ?? "pending",
							counts: {
								pending: 0,
								conflicts: 0,
								decisions: 0,
								materials: 0,
								review: 0,
								notice: 0,
								held: 0,
								handled: 0,
							},
							rows: [],
							offset: 0,
							nextOffset: null,
							complete: status !== "unavailable",
							sources: [{ source: "已知矛盾", status }],
						},
					},
				})),
			);
		});
		await page.goto("/?view=cockpit");
		await page.getByRole("button", { name: "已知矛盾", exact: true }).click();
		await expect(page.getByText(message)).toBeVisible();
		expect(await page.locator("body").evaluate((e) => e.scrollWidth)).toBeLessThanOrEqual(320);
	});
}

test("从项目内的矛盾锚点核对历史版本并回到当前判断", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await isolated(page);
	const current = {
		...item,
		conflictId: "copies",
		source: "conflict",
		section: "conflicts",
		headline: "新一版印数核对",
		href: `/?view=cockpit&conflict=copies&rev=${id}`,
		comparison: {
			before: "一册",
			after: "两册",
			beforeRevision: "prior",
			afterRevision: id,
			previousHref: "/?view=cockpit&conflict=copies&rev=prior",
		},
	};
	const previous = {
		...current,
		revision: "prior",
		href: current.comparison.previousHref,
		historical: true,
		currentRevision: id,
		headline: "原来的印数核对",
		comparison: undefined,
	};
	await page.route("**/api/trpc/**", async (route) => {
		const req = readIsolatedRuntimeTrpcRequest(route);
		if (
			!req.calls.every((call) =>
				["cockpit.listItems", "cockpit.getConflict", "cockpit.getItem"].includes(call.procedure),
			)
		)
			return route.fallback();
		await fulfillIsolatedRuntimeTrpcRequest(
			route,
			req.isBatch,
			req.calls.map(({ procedure, input }) => ({
				result: {
					data:
						procedure === "cockpit.listItems"
							? {
									section: "conflicts",
									counts: {
										pending: 0,
										conflicts: 1,
										decisions: 0,
										materials: 0,
										notice: 0,
										review: 0,
										handled: 0,
										held: 0,
									},
									rows: [current],
									offset: 0,
									nextOffset: null,
									complete: true,
									sources: [{ source: "已知矛盾", status: "ok" }],
								}
							: input.partId === "removed"
								? null
								: input.revision === "prior"
									? previous
									: current,
				},
			})),
		);
	});
	await page.goto("/studio?view=cockpit&conflict=copies&rev=prior&part=removed");
	await page.getByRole("button", { name: "查看当前版本" }).click();
	await expect(page.getByRole("heading", { name: current.headline })).toBeVisible();
	await expect(page).not.toHaveURL(/part=removed/);
	await page.goto("/studio?view=cockpit&conflict=copies&part=proof");
	await expect(page.getByRole("heading", { name: current.headline })).toBeVisible();
	await expect(page.locator("#part-proof")).toBeFocused();
	await expect(page).toHaveURL(/\/studio\?view=cockpit&conflict=copies&rev=.+&part=proof/);
	await page.getByText("前后对比").click();
	await page.getByText("打开上一版").click();
	await expect(page).toHaveURL(/\/studio\?view=cockpit&conflict=copies&rev=prior/);
	await expect(page.getByRole("heading", { name: previous.headline })).toBeVisible();
	await page.getByRole("button", { name: "查看当前版本" }).click();
	await expect(page.getByRole("heading", { name: current.headline })).toBeVisible();
});

test("窄屏从单件进入对话再返回，切换宽度保留同一个挂载点", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await isolated(page, { actions: true });
	await page.goto("/studio?view=cockpit");
	const field = page.getByRole("textbox", { name: "第 2 问回答" });
	await field.fill("手工样张");
	const trigger = page.getByRole("button", { name: "全局 Agent 对话" });
	await trigger.click();
	const panel = page.getByRole("dialog", { name: "全局 Agent 对话" });
	await expect(panel).toBeVisible();
	await expect(page.getByRole("banner")).toHaveCount(0);
	await page.keyboard.press("Tab");
	await expect(panel.locator(":focus")).toHaveCount(1);
	await expect(panel.getByTestId("embedded-conversation")).toHaveCount(1);
	await expect(panel.getByText("对话尚未接入", { exact: true })).toBeVisible();
	const shell = page.locator("#cockpit-chat");
	await expect(shell).toHaveCount(1);
	await shell.evaluate((e) => e.setAttribute("data-mounted", "once"));
	await panel.evaluate((e) => {
		if (e.contains(document.activeElement) && document.activeElement instanceof HTMLElement)
			document.activeElement.blur();
	});
	await page.keyboard.press("Escape");
	await expect(panel).toBeHidden();
	await expect(trigger).toBeFocused();
	await expect(field).toHaveValue("手工样张");
	await trigger.click();
	await page.setViewportSize({ width: 1280, height: 810 });
	await expect(page.getByRole("complementary", { name: "全局 Agent 对话" })).toBeVisible();
	await expect(shell).toHaveAttribute("data-mounted", "once");
	await expect(shell).toHaveCount(1);
	await expect(field).toHaveValue("手工样张");
	await page.setViewportSize({ width: 768, height: 1024 });
	await expect(shell).toBeHidden();
	await trigger.click();
	await page.getByRole("button", { name: "返回驾驶舱" }).click();
	await expect(field).toHaveValue("手工样张");
});

test("从详情返回原消息后，首个按键和整段替换都保留", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	const snapshot = {
		generation: "original",
		gaps: [],
		inputStatus: "not_found",
		asOf: "now",
		opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
		cursor: 1,
		writable: true,
		messages: [
			{
				inputId: "00000000-0000-4000-8000-000000000001",
				text: "核对画册用纸",
				recordedAt: 100,
				composed: false,
				inputStatus: "completed",
				reply: "请先看打样。",
				itemRef: { itemId: id, occurrenceId: id, revision: id },
			},
		],
	};
	await isolated(page, { snapshot });
	// 本例只有一条已完成的对话。模拟保持长请求，页面关闭时随浏览器上下文释放。
	await page.route("**/api/trpc/chiefConversation.waitForChange**", () => {});
	await page.goto(item.href);
	await page.getByRole("button", { name: "全局 Agent 对话" }).click();
	const panel = page.getByRole("dialog", { name: "全局 Agent 对话" });
	const message = panel.getByRole("article").filter({ hasText: "核对画册用纸" });
	const field = panel.getByRole("textbox", { name: "消息" });
	async function openAndReturn() {
		await message.getByRole("link", { name: "查看详情" }).click();
		await expect(panel).toBeHidden();
		await page.getByRole("button", { name: "返回对话" }).click();
		await expect(message).toBeFocused();
	}
	await openAndReturn();
	await field.press("a");
	await expect(field).toHaveValue("a");
	await openAndReturn();
	await expect(field).toHaveValue("a");
	await field.fill("请确认样张");
	await expect(field).toHaveValue("请确认样张");
});

test("查询会话失效时遮蔽已展示的问题并停止刷新", async ({ page }) => {
	await page.clock.install();
	let reads = 0;
	await isolated(page);
	await page.goto(item.href);
	const heading = page.getByRole("heading", { name: item.headline });
	await expect(heading).toBeVisible();
	await page.route("**/api/trpc/**", async (route) => {
		if (readIsolatedRuntimeTrpcRequest(route).calls.some((call) => call.procedure === "cockpit.listItems")) {
			reads++;
			await route.fulfill({ status: 401, json: { error: "session expired" } });
			return;
		}
		await route.fallback();
	});
	await page.getByRole("button", { name: "刷新", exact: true }).click();
	await expect(page.getByRole("alert")).toContainText("会话已失效");
	await expect(heading).toHaveCount(0);
	await page.evaluate(() => {
		window.dispatchEvent(new Event("online"));
		window.dispatchEvent(new PopStateEvent("popstate"));
	});
	await page.clock.fastForward(32_000);
	await expect(page.getByRole("alert")).toContainText("会话已失效");
	expect(reads).toBe(1);
});

test("运行时重启后先恢复本人会话再重读，授权已撤回则停止", async ({ page }) => {
	await isolated(page);
	await page.route("**/api/trpc/cockpit.waitForChange**", () => {});
	let reads = 0;
	let renewals = 0;
	let approved = true;
	await page.route("**/api/passcode/status", async (route) => {
		renewals++;
		await route.fulfill({ json: { required: !approved, authenticated: approved } });
	});
	await page.route("**/api/trpc/**", async (route) => {
		if (readIsolatedRuntimeTrpcRequest(route).calls.some((c) => c.procedure === "cockpit.getItem")) {
			reads++;
			if (reads === 1) {
				await route.fulfill({ status: 403, json: { error: "expired browser binding" } });
				return;
			}
		}
		await route.fallback();
	});
	await page.goto(item.href);
	await expect(page.getByRole("heading", { name: item.headline })).toBeVisible();
	expect(reads).toBe(2);
	expect(renewals).toBeGreaterThan(0);
	approved = false;
	await page.getByRole("button", { name: "刷新", exact: true }).click();
	await expect(page.getByRole("alert")).toContainText("会话已失效");
	expect(reads).toBe(2);
});

const longOptions = [
	"保留原计划的无涂布纸，重点保证铅笔注记和翻阅时的手感",
	"改用哑粉纸印刷，优先降低展厅内大面积顶灯造成的反光",
	"沿用亮面铜版纸，同时为跨页照片重新调整暗部层次",
	"人物章节选用暖白纸，风景章节保留高白度纸张",
	"只将作品索引改用薄纸，正文换成不易透印的厚纸",
	"将厚度不一的两类纸分别装订为主册与随身索引手册",
].map((label, i) => ({ optionId: String(i), label }));
const longQuestion = {
	decisionQuestionId: "book",
	questionMarkdown: item.headline,
	selectionMode: "single",
	allowsFreeformAnswer: true,
	options: longOptions,
	recommendation: {
		optionId: "1",
		reason: "顶灯在展柜正上方，使用低反光纸面能让站在走道不同位置的观众都看清作品细节。",
	},
	dimensions: ["展厅照明下的可读性", "预算与补印周期", "翻阅耐用性"].map((name) => ({
		name,
		options: longOptions.map(({ optionId }) => ({
			optionId,
			pro: "现有设备已经能完成试印，可以用同一张跨页原稿逐项检查人像和暗部细节。",
			con: "不同展柜的灯光角度不一致，交印之前还要为靠窗和顶灯两处分别核对样张。",
		})),
	})),
};
for (const [width, height] of [
	[320, 568],
	[390, 844],
	[768, 1024],
	[1100, 720],
	[1440, 900],
] as const) {
	test(`长中文与六个选项独立滚动，${width}px 的操作区始终可见`, async ({ page }) => {
		await page.setViewportSize({ width, height });
		await isolated(page, { customQuestion: longQuestion, trial: { mode: "off", deliveries: [], reports: [] } });
		await page.goto(item.href);
		const comparison = page.getByTestId("question-comparison");
		const submit = page.getByRole("button", { name: "提交回答" });
		const note = page.getByRole("textbox", { name: "标注问题" });
		await expect(submit).toBeInViewport({ ratio: 1 });
		await expect(note).toBeInViewport({ ratio: 1 });
		const rect = await page.getByTestId("inbox-main").boundingBox();
		expect(rect?.y).toBe(48);
		expect(rect?.height).toBe(height - 48);
		expect(await page.getByTestId("cockpit-header").evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
		const bottom = await submit.boundingBox();
		const top = await note.boundingBox();
		if (width >= 1100) expect(Math.abs((bottom?.y ?? 0) - (top?.y ?? 0))).toBeLessThan(5);
		else if (width < 500) expect(top?.height).toBeLessThanOrEqual(32);
		expect(
			await comparison.evaluate((el) => {
				el.scrollTop = el.scrollHeight;
				return el.scrollTop;
			}),
		).toBeGreaterThan(0);
		expect(await submit.boundingBox()).toEqual(bottom);
		await expect(submit).toBeDisabled();
		await page.getByRole("button", { name: "自己写答案（可不选）" }).click();
		const answer = page.getByRole("textbox", { name: "第 1 问回答" });
		await answer.fill("先用半张纸做一次小样再选。");
		await expect(page.getByRole("button", { name: "没意见，你们定" })).toBeDisabled();
		await page.getByRole("button", { name: "收起自由回答" }).click();
		await expect(answer).toHaveCount(0);
		await page.getByRole("button", { name: /查看自由回答/ }).click();
		await expect(answer).toHaveValue("先用半张纸做一次小样再选。");
		await answer.clear();
		await expect(answer).toBeVisible();
		await answer.fill("选择之外的新答案。");
		await expect(submit).toBeEnabled();
		await expect(submit).toBeInViewport({ ratio: 1 });
		await expect(page.locator("input:checked")).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
	});
}

test("给未选择的选项写评论，不当答案；输入标注只退回问题", async ({ page }) => {
	const sent: Record<string, unknown>[] = [];
	await isolated(page, { customQuestion: longQuestion });
	await page.route("**/api/trpc/**", async (route) => {
		const req = readIsolatedRuntimeTrpcRequest(route);
		if (!req.calls.every((c) => c.procedure === "cockpit.handleItem")) return route.fallback();
		const rows = req.calls.map((c) => {
			sent.push(c.input);
			return { result: { data: { ...c.input, result: "recorded", deliveryOutcome: "not_delivered" } } };
		});
		await fulfillIsolatedRuntimeTrpcRequest(route, req.isBatch, rows);
	});
	await page.goto(item.href);
	await page.getByRole("button", { name: /给保留原计划/ }).click();
	await page.getByRole("textbox", { name: /评论保留原计划/ }).fill("希望保留做对照。");
	await expect(page.getByRole("button", { name: "提交回答" })).toBeDisabled();
	const note = page.getByRole("textbox", { name: "标注问题" });
	await note.fill("没有单价信息，暂时无法判断。");
	await note.press("Enter");
	await expect(page.getByRole("button", { name: "提交回答" })).toHaveCount(0);
	expect(sent).toMatchObject([
		{ kind: "returnQuestion", text: "没有单价信息，暂时无法判断。", decisionQuestionId: "book" },
	]);
});

for (const outcome of ["offline", "conflict"] as const) {
	test(`同号事项所属端隔离与${outcome === "offline" ? "整端断线后核对" : "异地已处理"}`, async ({ page }) => {
		const calls = await isolated(page);
		const owner = "illustration";
		const headline = "样张装订方式？";
		const remote = {
			...item,
			headline,
			questionId: "paper",
			comments: [],
			capabilities: ["answer"],
			orderedQuestions: [
				{
					decisionQuestionId: "paper",
					questionMarkdown: headline,
					selectionMode: "single",
					allowsFreeformAnswer: true,
					options: [],
				},
			],
		};
		let directories = 0,
			lists = 0,
			submits = 0,
			checks = 0;
		let offline = false,
			handled = false;
		let sent: string | undefined;
		await page.route("**/api/trpc/cockpit.devices**", async (route) => {
			if (!directories++) {
				await route.fulfill({ status: 403, json: { error: "expired" } });
				return;
			}
			await route.fulfill({ json: { result: { data: { local: "画室", peers: [{ id: owner, label: "印厂" }] } } } });
		});
		await page.route("**/api/trpc/cockpit.forward**", async (route) => {
			const { request, owner: id } = route.request().postDataJSON();
			expect(id).toBe(owner);
			const reply = (data: unknown, status = "ok") =>
				route.fulfill({ json: { result: { data: { status, data } } } });
			if (offline) return reply(null, "offline");
			switch (request.name) {
				case "listItems":
					lists++;
					return reply({
						rows: [handled ? { ...remote, section: "handled" } : remote],
						projects: ["studio"],
						section: handled ? "handled" : "pending",
						offset: 0,
						nextOffset: null,
						counts: {
							pending: 1,
							held: 0,
							notice: 0,
							handled: 0,
							review: 0,
							decisions: 0,
							materials: 0,
							conflicts: 0,
						},
						generation: "first",
						complete: true,
						sources: [],
						version: "initial",
					});
				case "waitForChange":
					return;
				case "getItem":
					return reply(handled ? { ...remote, section: "handled", capabilities: [] } : remote);
				case "handleItem":
					submits++;
					sent = request.input.requestId;
					if (outcome === "offline") offline = true;
					else handled = true;
					return reply(null, handled ? "conflict" : "unknown");
				case "getHandlingResult":
					checks++;
					expect(request.input.requestId).toBe(sent);
					if (checks === 1) return reply(null);
					return reply({
						requestId: sent,
						itemId: item.itemId,
						kind: "answer",
						result: "recorded",
						deliveryOutcome: "delivered",
					});
				default:
					return reply(true);
			}
		});
		await page.goto(outcome === "conflict" ? item.href : "/?view=cockpit");
		const local = page.getByRole("button", { name: /这本画册/ });
		const peer = page.getByRole("button", { name: /样张装订/ });
		await expect(peer).toBeVisible();
		const before = lists;
		await peer.click();
		await expect(page.getByRole("heading", { name: headline })).toBeVisible();
		if (outcome === "offline") expect(lists).toBe(before);
		expect(directories).toBeGreaterThan(1);
		await page.locator("article textarea").first().fill("锁线");
		await page.getByRole("button", { name: "提交回答" }).click();
		if (outcome === "offline") {
			await expect(page.getByText(/提交结果未知/)).toBeVisible();
			await page.getByRole("button", { name: "刷新", exact: true }).click();
			await expect(page.getByText(/印厂.*连接中断/)).toBeVisible();
			await expect(page.getByText(/印厂.*结果未知/)).toBeVisible();
			await local.click();
			await expect(page.getByRole("heading", { name: item.headline })).toBeVisible();
			offline = false;
			await page.evaluate(() => window.dispatchEvent(new Event("online")));
			await expect(page.getByText(/未查到，查看原事项/)).toBeVisible();
			await page.getByRole("button", { name: "核对处理结果" }).click();
			await expect(page.getByText(/已核对回执/)).toBeVisible();
			expect(checks).toBe(2);
		} else {
			await expect(page.getByText("已在别处处理")).toBeVisible();
			await expect(page.getByRole("button", { name: /已处理/ }).first()).toHaveAttribute("aria-expanded", "true");
			await expect(peer).toBeVisible();
		}
		expect(submits).toBe(1);
		expect(calls).not.toContain("cockpit.handleItem");
	});
}

test.describe("全局 Agent 语音", () => {
	for (const width of [390, 1440]) {
		test(`全局语音只填草稿，点击后才提交 ${width}`, async ({ page }) => {
			await page.setViewportSize({ width, height: 844 });
			const snapshot = {
				generation: "one",
				gaps: [],
				inputStatus: "not_found",
				asOf: "now",
				opening: { decisions: [], shortTerm: "", longTerm: "", gaps: [], asOf: "now" },
				cursor: 1,
				writable: true,
				messages: [
					{
						inputId: "00000000-0000-4000-8000-000000000001",
						text: "合成查询",
						recordedAt: 10,
						composed: false,
						inputStatus: "completed",
						lookup: true,
						reply: "简短回答。\n出处 · W1 ｜ C1\n\n本次查询（合成材料）",
					},
				],
			};
			await isolated(page, { snapshot });
			await page.route("**/api/trpc/chiefConversation.waitForChange**", () => {});
			await page.route("**/api/trpc/voice.transcribe**", async (route) => {
				const request = readIsolatedRuntimeTrpcRequest(route);
				expect(request.calls[0]?.input.purpose).toBe("chief_conversation");
				await fulfillIsolatedRuntimeTrpcRequest(route, request.isBatch, [
					{ result: { data: { ok: true, text: "语音校对", accounted: true, corrections: [] } } },
				]);
			});
			let sent: Record<string, unknown> | undefined;
			await page.route("**/api/trpc/chiefConversation.send**", async (route) => {
				const request = readIsolatedRuntimeTrpcRequest(route);
				sent = request.calls[0]?.input;
				await fulfillIsolatedRuntimeTrpcRequest(route, request.isBatch, [
					{ result: { data: { ...snapshot, messages: [{ ...snapshot.messages[0], inputId: sent?.inputId }] } } },
				]);
			});
			await page.addInitScript(() => {
				navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
				Object.defineProperty(window, "speechSynthesis", {
					configurable: true,
					value: {
						getVoices: () => [],
						speak: (u: SpeechSynthesisUtterance) => {
							document.body.dataset.played = u.text;
							u.onend?.call(u, {} as SpeechSynthesisEvent);
						},
						cancel: () => {},
					},
				});
			});
			await page.goto(item.href);
			if (width === 390) await page.getByRole("button", { name: "全局 Agent 对话" }).click();
			const panel = page.getByRole(width === 390 ? "dialog" : "complementary", { name: "全局 Agent 对话" });
			const box = panel.getByRole("textbox", { name: "消息" });
			await panel.getByRole("button", { name: "念给我听" }).click();
			await expect(page.locator("body")).toHaveAttribute("data-played", "简短回答。");
			await box.pressSequentially("Hi ");
			await panel.getByRole("button", { name: "开始录音" }).click();
			await expect(panel.getByText("保留本次 WAV 供下载")).toBeVisible();
			await panel.getByRole("button", { name: "停止录音" }).click();
			await expect(box).toHaveValue("Hi 语音校对");
			await box.press("Enter");
			expect(sent).toBeUndefined();
			await box.press("End");
			await box.press("!");
			await panel.getByRole("button", { name: "发送", exact: true }).click();
			await expect
				.poll(() => sent)
				.toMatchObject({ text: "Hi 语音校对!", voiceInput: { original: "语音校对", composed: false } });
		});
	}
});
