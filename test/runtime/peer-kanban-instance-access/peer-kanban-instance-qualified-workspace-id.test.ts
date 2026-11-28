import { describe, expect, it } from "vitest";
import {
	buildPeerKanbanInstanceQualifiedWorkspaceId,
	isPersistentKanbanInstanceId,
	looksLikePeerKanbanInstanceQualifiedWorkspaceId,
	parsePeerKanbanInstanceQualifiedWorkspaceId,
} from "../../../src/core/peer-kanban-instance-qualified-workspace-id";

describe("限定项目 ID 编解码", () => {
	it("往返保持实例与 workspace 两段，且浏览器路径编码不改变它", () => {
		const qualified = buildPeerKanbanInstanceQualifiedWorkspaceId({
			persistentKanbanInstanceId: "abc123def456",
			workspaceId: "cline-kanban",
		});
		expect(qualified).toBe("abc123def456~cline-kanban");
		expect(encodeURIComponent(qualified)).toBe(qualified);
		expect(parsePeerKanbanInstanceQualifiedWorkspaceId(qualified)).toEqual({
			persistentKanbanInstanceId: "abc123def456",
			workspaceId: "cline-kanban",
		});
	});

	it("本机 ID 不被当成限定 ID", () => {
		expect(looksLikePeerKanbanInstanceQualifiedWorkspaceId("cline-kanban")).toBe(false);
		expect(parsePeerKanbanInstanceQualifiedWorkspaceId("cline-kanban")).toBeNull();
	});

	it.each([
		"~cline-kanban",
		"abc123def456~",
		"ABC123DEF456~cline-kanban",
		"abc123def45~cline-kanban",
		"abc123def456~other123inst~cline-kanban",
		"abc.23def456~cline-kanban",
	])("形状不合法的限定 ID %s 解析为 null，但仍被识别为声称带限定", (value) => {
		expect(looksLikePeerKanbanInstanceQualifiedWorkspaceId(value)).toBe(true);
		expect(parsePeerKanbanInstanceQualifiedWorkspaceId(value)).toBeNull();
	});

	it("拒绝用不合法的实例 ID 或已带限定的 workspaceId 构造", () => {
		expect(isPersistentKanbanInstanceId("abc123def456")).toBe(true);
		expect(isPersistentKanbanInstanceId("abc123def456x")).toBe(false);
		expect(() =>
			buildPeerKanbanInstanceQualifiedWorkspaceId({ persistentKanbanInstanceId: "short", workspaceId: "a" }),
		).toThrow();
		expect(() =>
			buildPeerKanbanInstanceQualifiedWorkspaceId({
				persistentKanbanInstanceId: "abc123def456",
				workspaceId: "abc123def456~a",
			}),
		).toThrow();
	});
});
