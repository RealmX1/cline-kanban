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
		timing,
		chat,
		trial,
	}: {
		actions?: boolean;
		missingInstanceId?: boolean;
		superseded?: boolean;
		snapshot?: object | null;
		customQuestion?: typeof longQuestion;
		timing?: { askedAt: number; pendingReturn: { at: number; reason: string } };
		chat?: { withdrawn: boolean; answer: string; editing?: boolean };
		trial?: object;
	} = {},
) {
	let receipt: Record<string, unknown> | undefined;
	const calls: string[] = [];
	const questionRow = customQuestion
		? {
				...item,
				source: "ask",
				askedAt: Date.now() - 7200000,
				questionPurpose: "preference",
				...(timing && { ...timing, questionPurpose: "authorization" }),
				headline: customQuestion.questionMarkdown,
				conversationSessionId: "print",
				taskCreatedAt: 10,
			}
		: item;
	await page.routeWebSocket("**/*", () => {});
	await page.route("**/api/**", async (route) => {
		if (!route.request().url().includes("/api/trpc/")) {
			await route.fulfill({ json: { required: false, authenticated: true } });
			return;
		}
		const req = readIsolatedRuntimeTrpcRequest(route);
		const responses = req.calls.map(({ procedure, input }) => {
			calls.push(procedure);
			const withdrawn = chat?.withdrawn;
			const current = chat
				? {
						...questionRow,
						source: "ask",
						section: withdrawn ? "handled" : "pending",
						waitingOn: withdrawn ? null : "你",
						handlingVersion: withdrawn ? "withdrawal" : id,
						sourceStatus: withdrawn ? "已在聊天里回答" : "等待回答",
						handling: withdrawn ? "提问方已撤下。这次撤下不代表你在驾驶舱做了选择，也不会生成决定或授权。" : null,
						evidence: [
							{ partId: "asked", label: "提问时间", text: "2026-01-10T08:00:00.000Z" },
							...(withdrawn
								? [
										{ partId: "withdrawal", label: "撤下时间", text: "2026-01-10T08:15:00.000Z" },
										{
											partId: "chat-answer",
											label: "聊天原话",
											text: "codex:studio#proof-01",
											originalKind: "text",
										},
									]
								: []),
						],
					}
				: questionRow;
			if (chat && procedure === "cockpit.devices") return { result: { data: { local: "画室", peers: [] } } };
			if (chat && procedure === "cockpit.getEvidence")
				return { result: { data: { kind: "text", text: chat.answer } } };
			if (chat && procedure === "cockpit.saveDraft" && input.editing) chat.editing = true;
			if (
				chat &&
				procedure === "cockpit.handleItem" &&
				input.kind === "resume" &&
				input.expectedHandlingVersion === "withdrawal"
			)
				chat.withdrawn = false;
			if (customQuestion && procedure === "runtime.getTaskConversationHistoryPage")
				return {
					result: {
						data: {
							availability: "available",
							notice: null,
							nextCursor: null,
							messages: [
								{
									id: "brief",
									role: "user",
									content: "帮我比较上周印厂送来的三种纸，重点看看展柜里的效果。",
									createdAt: 100,
								},
								{
									id: "sample",
									role: "assistant",
									content: "三种样张都放在了二楼展区。靠窗一侧的亮面纸反光，暖白纸上的人像肤色偏黄。",
									createdAt: 200,
								},
								{ id: "ask", role: "assistant", content: customQuestion.questionMarkdown, createdAt: 300 },
								{
									id: "latest",
									role: "assistant",
									content: "已将三种纸张的报价整理到打样记录中。",
									createdAt: 400,
								},
							],
						},
					},
				};
			if (customQuestion && procedure === "cockpit.devices")
				return { result: { data: { local: "画室", peers: [{ id: "press", label: "印厂" }] } } };
			if (customQuestion && procedure === "cockpit.forward") return { result: { data: { status: "old" } } };
			if (procedure === "chiefTrial.status") return { result: { data: trial ?? null } };
			if (customQuestion && procedure === "cockpit.getItem")
				return {
					result: {
						data: {
							...current,
							source: "ask",
							questionId: "question",
							capabilities: withdrawn
								? ["resume", "comment"]
								: ["answer", "hold", "returnQuestion", "noOpinion", ...(chat ? ["protectEdit"] : [])],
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
			const section = chat && input.around === id ? current.section : (input.section ?? "pending");
			const rows = [current, notice].filter((r) => r.section === section);
			const data =
				procedure === "cockpit.listItems"
					? {
							counts: {
								pending: withdrawn ? 0 : 1,
								held: 0,
								notice: 1,
								handled: withdrawn ? 1 : 0,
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
				[
					"cockpit.listItems",
					"cockpit.getConflict",
					"cockpit.getItem",
					"chiefConversation.snapshot",
					"chiefTrial.status",
				].includes(call.procedure),
			)
		)
			return route.fallback();
		await fulfillIsolatedRuntimeTrpcRequest(
			route,
			req.isBatch,
			req.calls.map(({ procedure, input }) => ({
				result: {
					data: procedure.startsWith("chief")
						? null
						: procedure === "cockpit.listItems"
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
	await page.setViewportSize({ width: 1366, height: 768 });
	await page.getByRole("button", { name: "收起事项详情" }).click();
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
	const label = trigger.getByText("全局 Agent", { exact: true });
	await expect(label).toBeInViewport({ ratio: 1 });
	expect(await label.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	await trigger.click();
	const panel = page.getByRole("dialog", { name: "全局 Agent 对话" });
	await expect(panel).toBeVisible();
	await expect(page.getByRole("banner")).toHaveCount(0);
	await page.keyboard.press("Tab");
	await expect(panel.locator(":focus")).toHaveCount(1);
	await expect(panel.getByTestId("embedded-conversation")).toHaveCount(1);
	await expect(panel.getByText("本机未配置全局 Agent。请在已配置的设备上打开驾驶舱。", { exact: true })).toBeVisible();
	await expect(panel.getByRole("link", { name: /驾驶舱/ })).toHaveCount(0);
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
	await expect(shell).toBeVisible();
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
		await expect(page.getByRole("button", { name: "保留中立，你们定" })).toBeDisabled();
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
			await page.getByRole("button", { name: /设备连接异常/ }).click();
			await expect(page.getByRole("dialog").getByText(/印厂.*连接中断/)).toBeVisible();
			await page.keyboard.press("Escape");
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
			await page.getByRole("button", { name: "全局 Agent 对话" }).click();
			const panel = page.getByRole(width === 390 ? "dialog" : "complementary", { name: "全局 Agent 对话" });
			const box = panel.getByRole("textbox", { name: "消息" });
			await panel.getByRole("button", { name: "念给我听" }).click();
			await expect(page.locator("body")).toHaveAttribute("data-played", "简短回答。");
			await box.pressSequentially("Hi ");
			await panel.getByRole("button", { name: "开始录音" }).click();
			await expect(panel.getByText("保留本次 WAV 供下载")).toBeVisible();
			await panel.getByRole("button", { name: "停止录音" }).click();
			await expect(box).toHaveValue("Hi 语音校对");
			await box.press("Escape");
			await page.reload();
			await page.getByRole("button", { name: "全局 Agent 对话" }).click();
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

const sampleQuestion = {
	...longQuestion,
	questionMarkdown: `**首批展览画册的内页，三种打样纸中选哪一种？**

这批画册只用于春季展览，首印两百册。**单册成本不能超过六十元**，周五前需要交付，改了印刷用纸要再等一天。以下比较均以同一批原稿和相同的装订工艺为准，封面与扉页暂时保持原样。

上周在展厅检查的五个位置
- 靠窗的长桌，午后有直射阳光
- 二楼的玻璃展柜，顶灯无法转向
- 入口的低矮展台，适合近距离阅读
- 临时阅览区，观众可以在页边做注记
- 出口书架，允许反复抽取样书

上次展览中，有访客提到大幅跨页照片反光明显。策展人希望保留暗部细节，装帧团队更关心书脊和整体厚度。请结合现场的小样决定整本画册的用纸。`,
	options: ["哑粉纸", "暖白纸", "亮面纸"].map((label, i) => ({ optionId: String(i), label })),
	recommendation: { optionId: "0", reason: "顶灯下反光少，暗部层次也较清楚，交期还有一天余量。" },
	dimensions: ["展厅效果", "成本与工期"].map((name, i) => ({
		name,
		options: [
			{ optionId: "0", pro: i ? "每册五十八元" : "不易反光", con: i ? "需再等一天" : "颜色略浅" },
			{ optionId: "1", pro: i ? "印厂有现货" : "适合做笔记", con: i ? "接近预算上限" : "白色略偏暖" },
			{ optionId: "2", pro: i ? "成本最低" : "黑色层次丰富", con: i ? "需重新校色" : "顶灯下有反光" },
		],
	})),
};
for (const [width, height] of [
	[1440, 900],
	[1280, 720],
	[1100, 768],
	[390, 844],
] as const) {
	test(`首屏排版 ${width}`, async ({ page }) => {
		await page.setViewportSize({ width, height });
		await isolated(page, { customQuestion: sampleQuestion, trial: { mode: "off", deliveries: [], reports: [] } });
		await page.goto(item.href);
		const table = page.getByTestId("question-comparison");
		const detail = page.locator("article").first();
		await expect(detail.locator("h1")).toHaveText("首批展览画册的内页，三种打样纸中选哪一种？");
		await expect(detail.locator("h1")).toBeInViewport({ ratio: 1 });
		await expect(detail.locator(".kb-markdown").getByText("单册成本不能超过六十元")).toBeInViewport({ ratio: 1 });
		await expect(detail.getByText("提问方建议选哑粉纸。")).toBeInViewport({ ratio: 1 });
		await expect(table).toBeInViewport({ ratio: 1 });
		for (const option of sampleQuestion.options)
			await expect(table.getByRole("radio", { name: option.label })).toBeInViewport({ ratio: 1 });
		const footer = page.getByTestId("decision-actions");
		const fixed =
			height - (await footer.boundingBox())!.y + (await page.getByTestId("cockpit-header").boundingBox())!.height;
		expect(fixed / height).toBeLessThanOrEqual(height === 720 ? 0.18 : 0.15);
		if (width >= 1100) await expect(page.locator('[data-spotlight-message="true"]')).toBeInViewport();
		const device = page.getByRole("button", { name: /设备连接异常/ });
		await expect(device).toBeVisible();
		await expect(page.getByRole("button", { name: "全局 Agent 对话" })).toHaveAttribute("title", /未启动/);
		if (process.env.COCKPIT_SCREENSHOTS) {
			await page.evaluate(() => document.fonts.ready);
			await page.screenshot({ path: `${process.env.COCKPIT_SCREENSHOTS}/${width}.png` });
		}
		await device.click();
		await expect(page.getByText(/版本过旧/)).toBeVisible();
		await page.keyboard.press("Escape");
		if (width < 1100) {
			await page.getByRole("button", { name: "展开原会话" }).click();
			await expect(page.locator('[data-spotlight-message="true"]')).toBeInViewport();
		}
	});
}

test("原会话能调宽收起，浮窗可键盘控制且始终让出提交区", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	await isolated(page, { customQuestion: sampleQuestion, trial: { mode: "off", deliveries: [], reports: [] } });
	await page.goto(item.href);
	const reader = page.getByRole("complementary", { name: "原会话" });
	const handle = page.getByRole("separator", { name: "调整事项详情和原会话宽度" });
	const initial = await reader.boundingBox();
	await handle.press("ArrowLeft");
	expect((await reader.boundingBox())!.width).toBeGreaterThan(initial!.width);
	await page.getByRole("button", { name: "收起原会话" }).click();
	await page.reload();
	await expect(page.getByRole("button", { name: "展开原会话" })).toBeVisible();
	const trigger = page.getByRole("button", { name: "全局 Agent 对话" });
	await trigger.press("Enter");
	const chat = page.locator("#cockpit-chat");
	await expect(chat.getByRole("button", { name: "启动", exact: true })).toBeVisible();
	const before = (await chat.boundingBox())!;
	await page.keyboard.press("Shift+Tab");
	await expect(chat.getByRole("button", { name: "移动全局 Agent 窗口" })).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	expect((await chat.boundingBox())!.x).toBeLessThan(before.x);
	const resize = chat.getByRole("button", { name: "调整全局 Agent 窗口大小" });
	await resize.press("ArrowRight");
	await resize.press("ArrowUp");
	const moved = (await chat.boundingBox())!;
	expect(moved.width).toBeGreaterThan(before.width);
	expect(moved.height).toBeLessThan(before.height);
	const submit = page.getByRole("button", { name: "提交回答" });
	await expect(submit).toBeInViewport({ ratio: 1 });
	expect(moved.y + moved.height).toBeLessThan((await submit.boundingBox())!.y);
	await page.keyboard.press("Escape");
	await expect(trigger).toBeFocused();
	await page.getByRole("radio", { name: "哑粉纸" }).check();
	await submit.click({ trial: true });
	await page.reload();
	await trigger.click();
	await expect(chat).toBeVisible();
	expect(await chat.boundingBox()).toEqual(moved);
	const grip = (await chat.getByRole("button", { name: "移动全局 Agent 窗口" }).boundingBox())!;
	await page.mouse.move(grip.x + 10, grip.y + 10);
	await page.mouse.down();
	await page.mouse.move(1279, 719);
	await page.mouse.up();
	const dragged = (await chat.boundingBox())!;
	expect(dragged.x + dragged.width).toBeLessThanOrEqual(1280);
	expect(dragged.y + dragged.height).toBeLessThan((await submit.boundingBox())!.y);
	await chat.getByRole("button", { name: "收起", exact: true }).click();
	await page.getByRole("button", { name: "展开原会话" }).click();
	expect((await reader.boundingBox())!.width).toBeGreaterThan(initial!.width);
});

test("跨端原会话只读，定位不到提示最新，换回事项保留回答", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	const calls = await isolated(page, { customQuestion: sampleQuestion });
	const owner = "printshop";
	const remote = {
		...item,
		itemId: "d".repeat(32),
		headline: "纸张的克重？",
		conversationSessionId: "side",
		taskCreatedAt: 100,
		href: `/?view=cockpit&item=${"d".repeat(32)}&occ=${id}&rev=${id}`,
		question: "纸张的克重？",
	};
	await page.route("**/api/trpc/cockpit.devices**", (route) =>
		route.fulfill({ json: { result: { data: { local: "画室", peers: [{ id: owner, label: "工坊" }] } } } }),
	);
	await page.route("**/api/trpc/cockpit.forward**", async (route) => {
		const req = readIsolatedRuntimeTrpcRequest(route);
		const request = req.calls[0]?.input.request as { name: string };
		const data =
			request.name === "getItem"
				? remote
				: request.name === "listItems"
					? {
							section: "pending",
							counts: { pending: 1 },
							rows: [remote],
							projects: ["studio"],
							sources: [],
							offset: 0,
							nextOffset: null,
							complete: true,
							version: id,
							generation: "one",
							protocol: 1,
						}
					: [];
		await route.fulfill({
			json: {
				result: {
					data: {
						status: "ok",
						data,
						cockpitHost: { configured: true, browserOrigin: "https://print.example:9044/" },
					},
				},
			},
		});
	});
	let received = "";
	await page.route("**/api/trpc/runtime.getTaskConversationHistoryPage**", async (route) => {
		const req = readIsolatedRuntimeTrpcRequest(route);
		if (req.calls[0]?.input.taskConversationSessionId !== "side") return route.fallback();
		received = route.request().headers()["x-kanban-workspace-id"] ?? "";
		await fulfillIsolatedRuntimeTrpcRequest(route, req.isBatch, [
			{
				result: {
					data: {
						availability: "available",
						messages: [{ id: "one", createdAt: 1, role: "assistant", content: "工坊样张已寄出" }],
						nextCursor: null,
						notice: null,
					},
				},
			},
		]);
	});
	await page.goto(item.href);
	await page.getByRole("button", { name: "自己写答案（可不选）" }).click();
	const box = page.getByRole("textbox", { name: "第 1 问回答" });
	await box.fill("先查纸样");
	await page.getByRole("button", { name: /纸张的克重/ }).click();
	await expect(page.getByText("工坊样张已寄出")).toBeVisible();
	await expect(page.getByText(/已转到最新记录/)).toBeVisible();
	expect(received).toBe(`${owner}~studio`);
	await page.getByRole("button", { name: "全局 Agent 对话" }).click();
	await expect(page.getByRole("link", { name: /打开 工坊 驾驶舱/ })).toHaveAttribute(
		"href",
		"https://print.example:9044/?view=cockpit",
	);
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: /首批展览/ }).click();
	await expect(box).toHaveValue("先查纸样");
	await expect(page.locator('[data-spotlight-message="true"]')).toBeVisible();
	expect(calls.some((c) => /start|resume|send/i.test(c))).toBe(false);
});

test("编号与加粗保留，工具提问能向前翻页定位，阅读器底部可操作", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	const questionMarkdown = `1. **保留 A？还是 B？**\n\n${"印刷说明。".repeat(110)}\n\n不能延误交期。`;
	await isolated(page, { customQuestion: { ...sampleQuestion, questionMarkdown } });
	const reads: unknown[] = [];
	await page.route("**/api/trpc/runtime.getTaskConversationHistoryPage**", async (route) => {
		const request = readIsolatedRuntimeTrpcRequest(route);
		const input = request.calls[0]!.input;
		reads.push([input.cursor, input.detailLevel]);
		const older = !!input.cursor;
		const messages = older
			? [
					{
						id: "call",
						role: "tool",
						createdAt: 10,
						meta: { toolRole: "call", toolName: "exec" },
						content: JSON.stringify({ question: questionMarkdown }),
					},
				]
			: Array.from({ length: 18 }, (_, i) => ({
					id: String(i),
					role: "assistant",
					content: `第 ${i} 张印刷材料已经确认。`,
					createdAt: 100 + i,
				}));
		await fulfillIsolatedRuntimeTrpcRequest(route, request.isBatch, [
			{
				result: { data: { availability: "available", messages, nextCursor: older ? null : "older", notice: null } },
			},
		]);
	});
	await page.goto(item.href);
	await expect(page.locator("article h1")).toHaveText("1. 保留 A？还是 B？");
	await expect(page.locator("article").getByText("不能延误交期。", { exact: true }).first()).toBeInViewport();
	await expect(page.locator('[data-spotlight-message="true"]')).toBeInViewport();
	expect(reads).toEqual([
		[null, "full"],
		["older", "full"],
	]);
	await page.getByRole("button", { name: "返回最新", exact: true }).click();
	await expect(page.getByRole("button", { name: "返回最新", exact: true })).toHaveCount(0);
	const scroll = page.locator("[data-transcript-document-scroll-container]");
	const position = await scroll.evaluate((el) => el.scrollTop);
	expect(position).toBeGreaterThan(0);
	await page.getByRole("button", { name: "收起原会话" }).click();
	await page.getByRole("button", { name: "展开原会话" }).click();
	await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(position);
	expect(reads).toHaveLength(2);
});

test("试用操作立即可见，外部启动和停止同步到收起的小窗", async ({ page }) => {
	const trial = { mode: "off", deliveries: [], reports: [], busy: false };
	await isolated(page, { trial });
	const trigger = page.getByRole("button", { name: "全局 Agent 对话" });
	await page.route("**/api/trpc/chiefConversation.waitForChange**", () => {});
	await page.route("**/api/trpc/chiefConversation.snapshot**", async (route) => {
		const req = readIsolatedRuntimeTrpcRequest(route);
		const data =
			trial.mode === "off"
				? null
				: {
						generation: "running",
						messages: [],
						opening: { decisions: [], gaps: [] },
						gaps: [],
						cursor: 1,
						writable: true,
					};
		await fulfillIsolatedRuntimeTrpcRequest(route, req.isBatch, [{ result: { data } }]);
	});
	await page.goto(item.href);
	await expect(trigger).toHaveAttribute("title", /未启动/);
	trial.mode = "active";
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect(page.getByRole("button", { name: "紧急停写" })).toBeVisible();
	await expect(trigger).toHaveAttribute("title", /空闲/);
	trial.mode = "off";
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect(trigger).toHaveAttribute("title", /未启动/);
});
for (const width of [390, 1440]) {
	test(`三种全局 Agent 形象可切换并保留 ${width}`, async ({ page }) => {
		await page.setViewportSize({ width, height: 844 });
		await isolated(page);
		await page.goto(item.href);
		const trigger = page.getByRole("button", { name: "全局 Agent 对话" });
		await expect(trigger.locator("svg")).toHaveAttribute("data-avatar", "pilot");
		await trigger.click();
		const menu = page.getByRole("button", { name: "更换全局 Agent 形象" });
		for (const [name, key] of [
			["夜航鸮", "owl"],
			["星环", "orbit"],
		] as const) {
			await menu.click();
			await page.getByRole("menuitemradio", { name }).click();
			await expect(menu.locator("svg").first()).toHaveAttribute("data-avatar", key);
		}
		await page.reload();
		await expect(trigger.locator("svg")).toHaveAttribute("data-avatar", "orbit");
	});
}

test("聊天答复撤下后只显示原话，用户可以重新打开", async ({ page }) => {
	const chat = { withdrawn: false, answer: "选哑粉纸，展柜里反光少。", editing: false };
	await page.setViewportSize({ width: 1440, height: 900 });
	const calls = await isolated(page, {
		customQuestion: { ...sampleQuestion, questionMarkdown: item.headline },
		chat,
		actions: true,
		trial: { mode: "off", deliveries: [], reports: [] },
	});
	const screenshot = async (stage: string) => {
		if (!process.env.COCKPIT_SCREENSHOTS) return;
		await page.evaluate(() => document.fonts.ready);
		await page.screenshot({ path: `${process.env.COCKPIT_SCREENSHOTS}/cockpit-${stage}.png` });
	};
	await page.goto(item.href);
	const option = page.getByRole("radio", { name: "哑粉纸" });
	await expect(option).toBeVisible();
	await screenshot("before");
	chat.withdrawn = true;
	await page.reload();
	await expect(page.getByRole("button", { name: /已处理/ }).first()).toHaveAttribute("aria-expanded", "true");
	await expect(page.getByText("已在聊天里回答", { exact: true })).toBeVisible();
	await expect(
		page.getByText("提问方已撤下。这次撤下不代表你在驾驶舱做了选择，也不会生成决定或授权。", { exact: true }),
	).toBeVisible();
	await expect(option).toHaveCount(0);
	await expect(page.getByRole("button", { name: "提交回答" })).toHaveCount(0);
	expect(calls).not.toContain("cockpit.getEvidence");
	await page.getByRole("button", { name: "查看原话" }).click();
	await expect(page.getByText(chat.answer)).toBeVisible();
	await screenshot("after");
	await page.getByRole("button", { name: "重新打开" }).click();
	await expect(option).toBeVisible();
	await option.focus();
	await expect.poll(() => chat.editing).toBe(true);
	expect(calls.filter((c) => c === "cockpit.handleItem")).toHaveLength(1);
});
for (const [width, height] of [
	[1440, 900],
	[390, 844],
] as const) {
	test(`形象拖动、键盘移动、就近展开和边界避让 ${width}`, async ({ page }) => {
		await page.setViewportSize({ width, height });
		await isolated(page, { trial: { mode: "off", deliveries: [], reports: [] } });
		await page.goto(item.href);
		const launcher = page.getByRole("button", { name: "全局 Agent 对话" });
		const chat = page.locator("#cockpit-chat");
		await expect(page.getByRole("heading", { name: item.headline })).toBeVisible();
		await expect(launcher.getByText("未启动")).toBeInViewport({ ratio: 1 });
		const icon = (await launcher.locator("svg").boundingBox())!;
		expect(icon.width).toBeGreaterThanOrEqual(width === 390 ? 58 : 86);
		expect(icon.height).toBeCloseTo(icon.width, 0);
		const initial = (await launcher.boundingBox())!;
		expect(initial.y).toBeGreaterThan(height * 0.6);
		expect(initial.y + initial.height).toBeLessThan(height * 0.9);
		expect(initial.x + initial.width).toBeLessThan(width - (width === 390 ? 24 : 56));
		const screenshot = async (state: string) => {
			if (!process.env.COCKPIT_SCREENSHOTS) return;
			await page.evaluate(() => document.fonts.ready);
			await page.screenshot({ path: `${process.env.COCKPIT_SCREENSHOTS}/${width}-${state}.png` });
		};
		await screenshot("default");
		const drag = async (x: number, y: number) => {
			const box = (await launcher.boundingBox())!;
			await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
			await page.mouse.down();
			await page.mouse.move(x, y, { steps: 6 });
			await page.mouse.up();
			await expect(chat).toBeHidden();
		};
		await drag(width === 390 ? 98 : 616, height * 0.57);
		const moved = (await launcher.boundingBox())!;
		expect(moved.x).toBeLessThan(initial.x - 100);
		await page.mouse.move(1, 1);
		await screenshot("moved");
		for (const key of ["ArrowLeft", "Home"]) {
			const allowed = await launcher.evaluate(
				(element, key) =>
					element.dispatchEvent(
						new KeyboardEvent("keydown", { key, metaKey: true, cancelable: true, bubbles: true }),
					),
				key,
			);
			expect(allowed).toBe(true);
		}
		expect(await launcher.boundingBox()).toEqual(moved);
		await launcher.press("ArrowRight");
		await launcher.press("ArrowUp");
		const adjusted = (await launcher.boundingBox())!;
		expect(adjusted.x).toBeCloseTo(moved.x + 16);
		expect(adjusted.y).toBeCloseTo(moved.y - 16);
		await page.reload();
		await expect(launcher.getByText("未启动")).toBeVisible();
		await expect.poll(() => launcher.boundingBox()).toEqual(adjusted);
		await launcher.press("Enter");
		await expect(chat).toBeVisible();
		const opened = (await chat.boundingBox())!;
		if (width === 390) {
			expect(opened).toEqual({ x: 0, y: 0, width, height });
		} else {
			expect(opened.x).toBeCloseTo(adjusted.x);
			expect(opened.y).toBeLessThanOrEqual(adjusted.y);
			expect(opened.y + opened.height).toBeGreaterThanOrEqual(adjusted.y + adjusted.height);
		}
		await page.keyboard.press("Escape");
		await expect(launcher).toBeFocused();
		await launcher.press("Home");
		await expect.poll(() => launcher.boundingBox()).toEqual(initial);
		await drag(1, 1);
		const top = (await launcher.boundingBox())!;
		expect(top.y).toBeGreaterThanOrEqual(48);
		const list = page.getByRole("navigation", { name: "收件箱" });
		if (width === 1440) {
			const nav = (await list.boundingBox())!;
			expect(top.x).toBeGreaterThan(nav.x + nav.width);
		} else {
			await page.getByRole("button", { name: "清单", exact: true }).click();
			await expect(list).toBeVisible();
			const nav = (await list.boundingBox())!;
			await expect.poll(async () => (await launcher.boundingBox())!.y).toBeGreaterThanOrEqual(nav.y + nav.height);
			await page.getByRole("button", { name: "单件", exact: true }).click();
			await expect.poll(() => launcher.boundingBox()).toEqual(top);
		}
		await drag(width - 2, height - 2);
		await page.setViewportSize({ width: 320, height: 568 });
		await expect(launcher).toBeInViewport({ ratio: 1 });
		await page.evaluate(() => {
			const viewport = window.visualViewport!;
			Object.defineProperties(viewport, { height: { value: 290 }, offsetTop: { value: 36 } });
			viewport.dispatchEvent(new Event("resize"));
		});
		await expect
			.poll(async () => {
				const box = (await launcher.boundingBox())!;
				return box.y + box.height;
			})
			.toBeLessThanOrEqual(326);
		await page.getByRole("button", { name: "清单", exact: true }).click();
		await expect(list).toBeVisible();
		await expect
			.poll(async () => {
				const avatar = await launcher.boundingBox();
				const nav = (await list.boundingBox())!;
				return avatar && avatar.y >= nav.y + nav.height && avatar.y + avatar.height <= 326;
			})
			.toBe(true);
	});
}

test("形象拖到下边界仍让出变高的答题操作栏", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await isolated(page, { customQuestion: sampleQuestion, trial: { mode: "off", deliveries: [], reports: [] } });
	await page.goto(item.href);
	const launcher = page.getByRole("button", { name: "全局 Agent 对话" });
	const footer = page.getByTestId("decision-actions");
	await expect(footer).toBeVisible();
	const first = (await launcher.boundingBox())!;
	await page.mouse.move(first.x + 20, first.y + 20);
	await page.mouse.down();
	await page.mouse.move(630, 899);
	await page.mouse.up();
	const check = async () => {
		await expect
			.poll(async () => {
				const button = (await launcher.boundingBox())!;
				return button.y + button.height;
			})
			.toBeLessThan((await footer.boundingBox())!.y);
	};
	await check();
	await footer.evaluate((el) => {
		el.style.minHeight = "180px";
	});
	await check();
	await page.getByRole("button", { name: "提交回答" }).scrollIntoViewIfNeeded();
	await launcher.click();
	const chat = (await page.locator("#cockpit-chat").boundingBox())!;
	expect(chat.y + chat.height).toBeLessThan((await footer.boundingBox())!.y);
});

test("保留阅读高度、对话尺寸，取消拖动或重置时恢复形象位置", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 720 });
	await isolated(page, { customQuestion: sampleQuestion, trial: { mode: "off", deliveries: [], reports: [] } });
	await page.addInitScript(() =>
		localStorage.setItem("chief.window.bounds", JSON.stringify({ left: 8, top: 8, width: 422, height: 408 })),
	);
	await page.goto(item.href);
	const launcher = page.getByRole("button", { name: "全局 Agent 对话" });
	await expect(page.locator('[data-spotlight-message="true"]')).toBeInViewport();
	const reader = (await page.locator("[data-transcript-document-scroll-container]").boundingBox())!;
	expect(reader.y + reader.height).toBeGreaterThan(710);
	await page.getByRole("button", { name: "收起原会话" }).click();
	const body = page.locator("article > div").first();
	const footer = page.getByTestId("decision-actions");
	const visible = await body.boundingBox();
	expect(visible!.y + visible!.height).toBeCloseTo((await footer.boundingBox())!.y, 0);
	const before = (await launcher.boundingBox())!;
	const touch = await page.context().newCDPSession(page);
	await touch.send("Emulation.setTouchEmulationEnabled", { enabled: true });
	await touch.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [{ x: before.x + 40, y: before.y + 40 }],
	});
	await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: 525, y: 260 }] });
	await expect.poll(async () => (await launcher.boundingBox())!.x).toBeLessThan(600);
	expect(await body.boundingBox()).toEqual(visible);
	await touch.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
	await touch.detach();
	await expect.poll(() => launcher.boundingBox()).toEqual(before);
	await launcher.press("Enter");
	const chat = page.locator("#cockpit-chat");
	const bounds = (await chat.boundingBox())!;
	expect(bounds.width).toBe(422);
	expect(bounds.height).toBe(408);
	expect(bounds.x + bounds.width).toBeCloseTo(before.x + before.width, 0);
	await page.keyboard.press("Escape");
	await launcher.press("ArrowLeft");
	await launcher.press("Enter");
	await page.getByRole("button", { name: "更换全局 Agent 形象" }).click();
	await page.getByRole("menuitem", { name: "恢复形象默认位置" }).click();
	await chat.getByRole("button", { name: "收起", exact: true }).click();
	await expect.poll(() => launcher.boundingBox()).toEqual(before);
	await page.setViewportSize({ width: 1024, height: 720 });
	await expect.poll(async () => (await launcher.locator("svg").boundingBox())!.width).toBeGreaterThanOrEqual(86);
});

test("手机软键盘挤压视口时，形象和操作栏仍可见，正在填写的答复不被覆盖", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await isolated(page, { customQuestion: sampleQuestion, trial: { mode: "off", deliveries: [], reports: [] } });
	await page.goto(item.href);
	const launcher = page.getByRole("button", { name: "全局 Agent 对话" });
	await page.getByRole("button", { name: "自己写答案（可不选）" }).click();
	const input = page.getByRole("textbox", { name: "第 1 问回答" });
	await input.fill("保留纸样");
	await page.evaluate(() => {
		const viewport = window.visualViewport!;
		Object.defineProperties(viewport, { height: { value: 405 }, offsetTop: { value: 92 } });
		viewport.dispatchEvent(new Event("resize"));
	});
	const actions = page.getByTestId("decision-actions");
	await expect
		.poll(async () => {
			const avatar = await launcher.boundingBox();
			const answer = (await input.boundingBox())!;
			const footer = (await actions.boundingBox())!;
			return (
				avatar &&
				answer.y >= 92 + 48 &&
				answer.y + answer.height <= avatar.y &&
				avatar.y + avatar.height <= footer.y &&
				footer.y + footer.height <= 497
			);
		})
		.toBe(true);
	await expect(input).toHaveValue("保留纸样");
	const content = page.locator("article > div").first();
	await content.evaluate(async (el) => {
		el.scrollTop = 0;
		window.visualViewport!.dispatchEvent(new Event("scroll"));
		await new Promise(requestAnimationFrame);
	});
	expect(await content.evaluate((el) => el.scrollTop)).toBe(0);
});

test("待决定同时标明排序、原提问和最近归队依据", async ({ page }) => {
	const now = Date.parse("2026-01-10T08:00:00Z");
	await page.clock.setFixedTime(now);
	const timing = { askedAt: now - 7200000, pendingReturn: { at: now - 12 * 60000, reason: "resume" } };
	await isolated(page, { customQuestion: sampleQuestion, timing });
	await page.goto(item.href);
	const inbox = page.getByRole("navigation", { name: "收件箱" });
	await expect(inbox.getByText(/最早在前/)).toBeVisible();
	await expect(inbox.getByText("提问 2 小时前")).toBeVisible();
	await expect(inbox.getByText("手动恢复 12 分钟前")).toBeVisible();
	await expect(inbox.getByText(/需授权/)).toBeVisible();
	await expect(inbox.getByText(/#book/)).toHaveAttribute("title", /需授权.*#book.*任务提问.*studio/);
	await page.clock.setFixedTime(now + 60000);
	await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
	await expect(inbox.getByText("手动恢复 13 分钟前")).toBeVisible();
	const detail = page.locator("article").first();
	for (const at of [timing.askedAt, timing.pendingReturn.at]) {
		const time = detail.locator(`time[datetime="${new Date(at).toISOString()}"]`).first();
		await expect(time).toBeVisible();
		await expect(time).toHaveText(/2026/);
	}
	await detail.getByText("来源与时间").click();
	await expect(detail.getByText(/会话编号.*print/)).toBeVisible();
	await expect(detail.locator("details").getByText(/最近归队.*手动恢复/)).toBeVisible();
});

test("三栏分别收展调宽，保持草稿、相邻栏比例和最少一栏", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await isolated(page, { customQuestion: sampleQuestion });
	await page.goto(item.href);
	const inbox = page.getByRole("navigation", { name: "收件箱" });
	const reader = page.getByRole("complementary", { name: "原会话" });
	const detail = page.locator("article").first();
	const toggle = async (name: string) => {
		await page.getByRole("button", { name: "布局", exact: true }).click();
		await page.locator("[data-radix-popper-content-wrapper]").getByRole("button", { name, exact: true }).click();
		await page.keyboard.press("Escape");
	};
	const divider = page.getByRole("separator", { name: "调整收件箱和事项详情宽度" });
	await expect(divider).toBeVisible();
	await expect(page.locator('[data-spotlight-message="true"]')).toBeVisible();
	const before = (await inbox.boundingBox())!.width;
	const transcript = (await reader.boundingBox())!.width;
	const handle = (await divider.boundingBox())!;
	await page.mouse.move(handle.x, handle.y + 80);
	await page.mouse.down();
	await page.mouse.move(handle.x + 80, handle.y + 80, { steps: 3 });
	await page.mouse.up();
	await expect.poll(async () => (await inbox.boundingBox())!.width).toBeCloseTo(before + 80, 0);
	expect((await reader.boundingBox())!.width).toBeCloseTo(transcript);
	const option = page.getByRole("radio", { name: "暖白纸" });
	await option.check();
	await page.getByRole("button", { name: "收起事项详情" }).click();
	await expect(detail).toBeHidden();
	await page.getByRole("separator", { name: "调整收件箱和原会话宽度" }).press("ArrowRight");
	await page.getByRole("button", { name: "收起收件箱" }).click();
	await expect(page.getByRole("button", { name: "收起原会话" })).toBeDisabled();
	await expect(reader).toBeVisible();
	await page.setViewportSize({ width: 1024, height: 768 });
	await expect(detail).toBeVisible();
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(detail).toBeHidden();
	await toggle("展开事项详情");
	await expect(option).toBeChecked();
	await page.getByRole("button", { name: "收起原会话" }).click();
	await expect(detail).toBeVisible();
	await expect(inbox).toBeHidden();
	await toggle("展开收件箱");
	await page.getByRole("button", { name: "收起事项详情" }).click();
	await expect(inbox).toBeVisible();
	await expect(detail).toBeHidden();
	await page.reload();
	await expect(page.getByRole("button", { name: "收起收件箱" })).toBeDisabled();
	await page.getByRole("button", { name: "全局 Agent 对话" }).click();
	await expect.poll(async () => (await page.locator("#cockpit-chat").boundingBox())?.height ?? 0).toBeGreaterThan(340);
	await page.keyboard.press("Escape");
	await inbox.getByRole("button", { name: /首批展览/ }).click();
	await expect(detail).toBeVisible();
	await page.reload();
	await expect(detail).toBeVisible();
	await page.getByRole("button", { name: "展开原会话" }).click();
	await expect.poll(async () => (await inbox.boundingBox())!.width).toBeCloseTo(before + 80, 0);
	await toggle("恢复默认布局");
	await expect.poll(async () => (await inbox.boundingBox())!.width).toBeCloseTo(before);
});

test("沿用旧原会话偏好，窄屏双栏触控调宽后可以恢复", async ({ page }) => {
	await page.setViewportSize({ width: 1366, height: 800 });
	await page.addInitScript(() => {
		if (!localStorage.getItem("cockpit.layout")) {
			localStorage.setItem("cockpit.transcript.width", "40");
			localStorage.setItem("cockpit.transcript.collapsed", "true");
		}
	});
	const calls = await isolated(page, { customQuestion: sampleQuestion });
	await page.goto(item.href);
	await expect(page.locator("article h1")).toBeVisible();
	expect(calls).not.toContain("runtime.getTaskConversationHistoryPage");
	await page.getByRole("button", { name: "展开原会话" }).click();
	const reader = page.getByRole("complementary", { name: "原会话" });
	await expect(reader).toBeVisible();
	expect((await reader.boundingBox())!.width).toBeCloseTo(1364 * 0.4, 0);
	await page.setViewportSize({ width: 769, height: 768 });
	const nav = page.getByRole("navigation", { name: "收件箱" });
	const bar = page.getByRole("separator", { name: "调整收件箱和事项详情宽度" });
	await expect(reader).toBeHidden();
	const start = Number(await bar.getAttribute("aria-valuenow"));
	const touch = async (type: string, x: number) =>
		bar.evaluate(
			(target, { type, x }) => {
				const point = new Touch({ identifier: 1, target, clientX: x, clientY: 150 });
				target.dispatchEvent(
					new TouchEvent(type, {
						changedTouches: [point],
						touches: type === "touchend" ? [] : [point],
						bubbles: true,
						cancelable: true,
					}),
				);
			},
			{ type, x },
		);
	await touch("touchstart", start);
	await touch("touchmove", start + 80);
	await touch("touchend", start + 80);
	await expect.poll(async () => (await nav.boundingBox())!.width).toBeCloseTo(start + 80, 0);
	await page.reload();
	await expect(nav).toBeVisible();
	expect((await nav.boundingBox())!.width).toBeCloseTo(start + 80, 0);
	await page.setViewportSize({ width: 1366, height: 800 });
	await expect(reader).toBeVisible();
	await expect.poll(async () => (await reader.boundingBox())!.width).toBeCloseTo(1364 * 0.4, 0);
});

test("收起后保留滚动，手动选择恢复详情，折叠的原会话不再读取", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 480 });
	const calls = await isolated(page, { customQuestion: sampleQuestion });
	await page.goto(item.href);
	await expect(page.locator('[data-spotlight-message="true"]')).toBeVisible();
	const inbox = page.getByRole("navigation", { name: "收件箱" });
	const detail = page.locator("article").first().locator(":scope > div").first();
	await inbox.evaluate((el) => {
		el.scrollTop = 70;
	});
	await detail.evaluate((el) => {
		el.scrollTop = 80;
	});
	const menu = page.getByRole("button", { name: "布局", exact: true });
	await menu.click();
	const controls = page.locator("[data-radix-popper-content-wrapper]");
	for (const name of ["收件箱", "事项详情"]) {
		await controls.getByRole("button", { name: `收起${name}` }).click();
		await controls.getByRole("button", { name: `展开${name}` }).click();
	}
	await page.keyboard.press("Escape");
	expect(await inbox.evaluate((el) => el.scrollTop)).toBe(70);
	expect(await detail.evaluate((el) => el.scrollTop)).toBe(80);
	await page.getByRole("button", { name: "收起事项详情" }).click();
	await inbox.getByRole("button", { name: /首批展览/ }).click();
	await expect(detail).toBeVisible();
	await expect(page.locator('[data-spotlight-message="true"]')).toBeVisible();
	await page.getByRole("button", { name: "收起原会话" }).click();
	const count = () => calls.filter((c) => c === "runtime.getTaskConversationHistoryPage").length;
	const before = count();
	await inbox.getByRole("button", { name: /首批展览/ }).click();
	await expect(detail).toBeVisible();
	expect(count()).toBe(before);
});

test("分隔条的空点击不会保存临时受限的宽度", async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 810 });
	await isolated(page, { customQuestion: sampleQuestion });
	await page.goto(item.href);
	const divider = page.getByRole("separator", { name: "调整收件箱和事项详情宽度" });
	await divider.press("ArrowLeft");
	const saved = () => page.evaluate(() => localStorage.getItem("cockpit.layout"));
	const before = await saved();
	await page.setViewportSize({ width: 1100, height: 720 });
	await expect(divider).toHaveAttribute("aria-valuenow", "200");
	await divider.click();
	expect(await saved()).toEqual(before);
});

test("弹窗延续收起状态，手机历史导航不改写桌面布局", async ({ page }) => {
	await page.setViewportSize({ width: 1360, height: 860 });
	await isolated(page, { customQuestion: sampleQuestion });
	await page.addInitScript(() => {
		window.name = "kanban-cockpit-test";
		window.opener = window;
		localStorage.setItem("cockpit.layout", JSON.stringify({ visible: ["inbox"], ratios: {} }));
	});
	await page.goto(item.href);
	await expect(page.getByRole("button", { name: "收起收件箱" })).toBeDisabled();
	await expect(page.getByRole("heading", { name: /首批展览/ })).toBeHidden();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.getByRole("heading", { name: /首批展览/ })).toBeVisible();
	await page.evaluate(() => {
		history.pushState(null, "", `${location.href}&part=proof`);
		window.dispatchEvent(new PopStateEvent("popstate"));
	});
	await expect(page.locator("#part-proof")).toBeFocused();
	await page.setViewportSize({ width: 1360, height: 860 });
	await expect(page.getByRole("button", { name: "收起收件箱" })).toBeDisabled();
	await expect(page.getByRole("heading", { name: /首批展览/ })).toBeHidden();
});
