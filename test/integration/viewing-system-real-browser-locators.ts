import type { Locator, Page } from "../../web-ui/node_modules/playwright-core";

/**
 * 真实浏览器检查在统一任务视图（docs/viewing-system-scope-grouping-and-activity-window.md）里定位任务与分区的共用入口。
 *
 * 单项目看板退役后，任务不再有 `[data-task-id]` 卡片与 `[data-column-id]` 列：首页与 Focus View 左栏都按分区列出精简行，
 * 行 hover 才展开完整卡（卡片动作在经 Portal 定位的动作组里）。同号任务跨项目会撞号，所以主行一律按
 * `(workspaceId, taskId)` 的行锚点找；Pinned 分区里的副本与焦点 Sticky 副本不带行锚点。
 */

export const SELECTED_BOARD_OR_SINGLE_PROJECT_SCOPE_STORAGE_KEY = "kanban.selected-board-or-single-project-scope.v1";
export const VIEWING_SYSTEM_GROUPING_MODE_STORAGE_KEY = "kanban.viewing-system-grouping-mode.v1";
export const VIEWING_SYSTEM_ACTIVITY_WINDOW_STORAGE_KEY = "kanban.viewing-system-activity-window.v1";

export type ViewingSystemRealBrowserScope = "board_scope_all_projects" | "single_project_scope";
export type ViewingSystemRealBrowserGroupingMode = "task_stage_grouping" | "action_grouping";
export type ViewingSystemRealBrowserActivityWindow = "last_7_days" | "last_30_days" | "all_time";

export interface ViewingSystemRealBrowserPreferences {
	scope?: ViewingSystemRealBrowserScope;
	groupingMode?: ViewingSystemRealBrowserGroupingMode;
	activityWindow?: ViewingSystemRealBrowserActivityWindow;
}

function listPreferenceStorageEntries(preferences: ViewingSystemRealBrowserPreferences): Array<[string, string]> {
	const entries: Array<[string, string | undefined]> = [
		[SELECTED_BOARD_OR_SINGLE_PROJECT_SCOPE_STORAGE_KEY, preferences.scope],
		[VIEWING_SYSTEM_GROUPING_MODE_STORAGE_KEY, preferences.groupingMode],
		[VIEWING_SYSTEM_ACTIVITY_WINDOW_STORAGE_KEY, preferences.activityWindow],
	];
	return entries.flatMap(([key, value]) => (value === undefined ? [] : [[key, value] as [string, string]]));
}

/**
 * 写本标签页（sessionStorage）与新标签页默认值（localStorage）。分组是独立于范围的状态：首次加载时由当时的范围推出后
 * 就落进本标签页，之后只切范围不会改分组，所以检查切范围时要连分组一起写。下一次导航 / 重载后生效。
 */
export async function presetViewingSystemPreferencesForThisBrowserTab(
	page: Page,
	preferences: ViewingSystemRealBrowserPreferences,
): Promise<void> {
	await page.evaluate((entries) => {
		for (const [key, value] of entries) {
			sessionStorage.setItem(key, value);
			localStorage.setItem(key, value);
		}
	}, listPreferenceStorageEntries(preferences));
}

/** 新开的浏览器上下文在页面脚本之前写好偏好（例如打包态检查的初始页面）。 */
export function buildViewingSystemPreferencesInitScript(preferences: ViewingSystemRealBrowserPreferences): string {
	return `for (const [key, value] of ${JSON.stringify(listPreferenceStorageEntries(preferences))}) { sessionStorage.setItem(key, value); localStorage.setItem(key, value); }`;
}

export function viewingSystemSection(scope: Page | Locator, sectionId: string): Locator {
	return scope.locator(`[data-viewing-system-section-id="${sectionId}"]`).first();
}

/** 任务在主分区里的那一行（不含 Pinned 副本与焦点 Sticky 副本）。 */
export function viewingSystemMainTaskRow(scope: Page | Locator, workspaceId: string, taskId: string): Locator {
	return scope
		.locator(`[data-verification-anchor="cross-project-task-switcher-section-row:${workspaceId}:${taskId}"]`)
		.first();
}

/** 单项目夹具里不会撞号时按任务 ID 找主行（仍排除 Pinned 副本与焦点 Sticky 副本）。 */
export function viewingSystemMainTaskRowByTaskId(scope: Page | Locator, taskId: string): Locator {
	return scope
		.locator(
			`[data-cross-project-task-switcher-task-id="${taskId}"][data-verification-anchor^="cross-project-task-switcher-section-row:"]`,
		)
		.first();
}

/** 该任务的任意一行（含 Pinned 副本），用于只关心「列出了没有」的断言。 */
export function viewingSystemTaskRows(scope: Page | Locator, taskId: string): Locator {
	return scope.locator(`[data-cross-project-task-switcher-task-id="${taskId}"]`);
}

/**
 * 点行打开任务（Backlog 行原地打开编辑器）。用键盘触发行的打开按钮：行左上角可能是多选发起的复选框，
 * 中部元数据行有独立可交互的工具提示，按坐标点击都可能落到别的控件上。
 */
export async function openTaskFromViewingSystemRow(row: Locator): Promise<void> {
	await row.waitFor();
	await row.locator("[data-cross-project-task-switcher-compact-row-open-task]").first().press("Enter");
}

/**
 * 分区头的折叠按钮。首页列头的可访问名称是 `Expand/Collapse <标题>`，Focus View 竖排卡头是 `展开/收起 <标题>`；
 * 两种呈现在同一检查里来回切，按动作取名称即可。
 */
export function viewingSystemSectionToggleButton(
	section: Locator,
	title: string,
	action: "expand" | "collapse",
): Locator {
	const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const verbs = action === "expand" ? "Expand|展开" : "Collapse|收起";
	return section.getByRole("button", { name: new RegExp(`^(?:${verbs}) ${escapedTitle}$`) }).first();
}

/** 展开分区（已展开时不动）。分区标题按钮的可访问名称是 `Expand <标题>` / `Collapse <标题>`。 */
export async function expandViewingSystemSectionIfCollapsed(section: Locator): Promise<void> {
	await section.waitFor();
	const toggle = section.locator("button[aria-expanded]").first();
	if ((await toggle.count()) > 0 && (await toggle.getAttribute("aria-expanded")) === "false") await toggle.click();
}

/** 卡片动作组经 Portal 渲染在 body 下，由卡内占位的 aria-owns 指回；取当前可见那份。 */
export async function taskCardActionToolbarOwnedBy(page: Page, source: Locator): Promise<Locator> {
	const toolbarId = (await source
		.locator("[data-task-card-action-toolbar-placeholder]")
		.evaluateAll((elements) =>
			elements.find((element) => !element.closest("[hidden], [inert]"))?.getAttribute("aria-owns"),
		)) as string | undefined;
	if (!toolbarId) throw new Error("卡片缺少悬浮动作组归属");
	return page.locator(`[id=${JSON.stringify(toolbarId)}]`);
}

/** hover 精简行直到它原地展开成完整卡，返回展开后的行（完整卡就在行内）；已经展开时直接返回。 */
export async function hoverViewingSystemRowUntilFullTaskCard(page: Page, row: Locator): Promise<Locator> {
	await row.waitFor();
	const expandedTitle = row
		.and(page.locator('[data-cross-project-task-switcher-row-in-place-expansion-state="expanded_in_place_by_hover"]'))
		.locator("[data-task-card-title]")
		.first();
	// 先进再出再进：在这一行上点过卡片动作后，它的 hover 展开被抑制到指针离开该行为止；两次落点不同，
	// 否则指针仍在列表里时坐标没变会被当成「布局把行换到静止的光标下」而忽略。运行中的行会随对话进展重排，
	// 落点按每次动作当时的位置算，没展开就重来。
	const compactRow = row.locator("[data-cross-project-task-switcher-compact-row-placeholder]").first();
	for (let attempt = 0; attempt < 4; attempt += 1) {
		if (await expandedTitle.isVisible()) return row;
		try {
			await row.scrollIntoViewIfNeeded({ timeout: 2_000 });
			await compactRow.hover({ position: { x: 40, y: 6 }, timeout: 2_000 });
			await page.mouse.move(0, 0);
			await compactRow.hover({ position: { x: 48, y: 8 }, timeout: 2_000 });
			await expandedTitle.waitFor({ timeout: 3_000 });
			return row;
		} catch {
			await page.mouse.move(0, 0);
		}
	}
	await expandedTitle.waitFor();
	return row;
}

/**
 * 卡片侧挂附件（定位部署后验证、关联任务预览）同样经 Portal 渲染在 body 下，由卡片根的 aria-owns 指回；
 * 只在卡片 hover、附件获得键盘焦点或其弹层打开时可见。找不到时返回 null。
 */
export async function taskCardSideAttachmentsOwnedBy(page: Page, card: Locator): Promise<Locator | null> {
	const attachmentsId = await card.evaluate((root) => {
		for (const owner of [root, ...Array.from(root.querySelectorAll("[aria-owns]"))]) {
			if (owner.closest("[hidden], [inert]")) continue;
			for (const id of (owner.getAttribute("aria-owns") ?? "").split(/\s+/)) {
				if (id && root.ownerDocument.getElementById(id)?.hasAttribute("data-task-card-side-attachments")) return id;
			}
		}
		return null;
	});
	return attachmentsId ? page.locator(`[id=${JSON.stringify(attachmentsId)}]`) : null;
}

/**
 * 用键盘触发卡片侧挂附件里的按钮：附件在卡片 hover 区之外，指针移过去时卡片可能已失去 hover，焦点则让它保持可见。
 * 卡体可能晚于外层出现（例如 PDV 条目先画标题行兜底，读到快照后才换成真实卡体），所以先等附件挂上。
 */
export async function pressTaskCardSideAttachmentAction(page: Page, card: Locator, action: string): Promise<void> {
	await card.waitFor();
	const deadline = Date.now() + 10_000;
	let attachments = await taskCardSideAttachmentsOwnedBy(page, card);
	while (!attachments && Date.now() < deadline) {
		await page.waitForTimeout(100);
		attachments = await taskCardSideAttachmentsOwnedBy(page, card);
	}
	if (!attachments) throw new Error("卡片缺少侧挂附件");
	await attachments.getByRole("button", { name: action, exact: true }).first().press("Enter");
}

/** 在行展开出的完整卡上点卡片动作：动作在卡内、它的 Portal 动作组或侧挂附件里。 */
export async function clickTaskCardActionOnViewingSystemRow(page: Page, row: Locator, action: string): Promise<void> {
	const expandedRow = await hoverViewingSystemRowUntilFullTaskCard(page, row);
	const sideAttachments = await taskCardSideAttachmentsOwnedBy(page, expandedRow);
	if (sideAttachments && (await sideAttachments.getByRole("button", { name: action, exact: true }).count()) > 0) {
		await pressTaskCardSideAttachmentAction(page, expandedRow, action);
		return;
	}
	const actionButtonOf = async (fullCardRow: Locator) =>
		(await taskCardActionToolbarOwnedBy(page, fullCardRow))
			.getByRole("button", { name: action, exact: true })
			.or(fullCardRow.getByRole("button", { name: action, exact: true }))
			.first();
	try {
		await (await actionButtonOf(expandedRow)).click({ timeout: 3_000 });
	} catch {
		// 点击前的自动滚动可能让分区首行瞬间滑到吸顶分区标题下、指针被拦截；重试期间指针离开了行、展开已收起：
		// 重新展开后用键盘触发同一按钮。
		await page.mouse.move(0, 0);
		await (await actionButtonOf(await hoverViewingSystemRowUntilFullTaskCard(page, row))).press("Enter");
	}
}
