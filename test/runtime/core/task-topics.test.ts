import { describe, expect, it } from "vitest";
import type { TopicEdge, TopicMaterial, TopicSource } from "../../../src/core/task-topics-contract";
import { prepareClassification, topicByName } from "../../../src/task-topics/classification";
import {
	applyCorrection,
	discardPeers,
	emptyLibrary,
	memberAdvice,
	visibleSnapshot,
} from "../../../src/task-topics/library";
import { keyOf, normalizeSources } from "../../../src/task-topics/material";
import { requirePeer } from "../../../src/task-topics/peers";

const a = "aaaaaaaaaaaa",
	b = "bbbbbbbbbbbb";
function material(taskId: string, title = taskId, instanceId = a): TopicMaterial {
	return {
		instanceId,
		project: "project",
		workspaceId: "p",
		originalWorkspaceId: "p",
		title,
		createdAt: 1,
		taskId,
		summary: "",
	};
}
const edge = (source: string, target: string): TopicEdge => ({
	source,
	target,
	id: source + target,
	symmetric: false,
	kind: "reference_requirement_originates_from",
});
describe("话题归属的边界", () => {
	it("保留项目迁移原身份，双端交接吻合才归一，区分同号新代次", () => {
		const left = material("t"),
			right = material("t", "t", b);
		const oldKey = keyOf(left);
		left.workspaceId = "other";
		const other = { ...left, createdAt: 2 };
		const source: TopicSource = { cards: [left, right, other], edges: [edge(oldKey, keyOf(right))] };
		expect(normalizeSources([source]).cards.size).toBe(3);
		left.claim = { id: "1", side: "released", other: { ...right } };
		right.claim = { id: "2", side: "active", other: { ...left } };
		expect(normalizeSources([source]).cards.size).toBe(3);
		right.claim.id = "1";
		const result = normalizeSources([source]);
		expect(result.cards.get(oldKey)?.instanceId).toBe(b);
		const offline = normalizeSources([{ cards: [right], edges: [] }], result.verifiedClaims);
		expect(offline.cards.get(oldKey)?.instanceId).toBe(b);
		const changed = normalizeSources([{ cards: [{ ...right, createdAt: 3 }], edges: [] }], result.verifiedClaims);
		expect(changed.cards.has(oldKey)).toBe(false);
		expect(result.cards.size).toBe(2);
		expect(result.edges).toEqual([]);
	});
	it("不同项目可共享话题，类型标签和操作不形成团簇", () => {
		const cards = new Map([
			["a", material("a", "[FIX,UI]测试列车红灯归因")],
			["b", { ...material("b", "[FEAT,AGENT]测试列车失败重跑"), project: "客户端" }],
			["c", material("c", "[FIX,UI]设备配对")],
			["d", material("d", "[FIX,UI]心跳状态")],
		]);
		const initial = prepareClassification(cards, [], new Map());
		expect(initial.suggestions.get("a")?.primary).toBeTruthy();
		expect(initial.suggestions.get("a")?.primary).toBe(initial.suggestions.get("b")?.primary);
		expect(initial.suggestions.get("c")?.primary).toBeNull();
		const withLinks = prepareClassification(
			cards,
			[{ ...edge("c", "d"), kind: "interaction_execution_configuration_changed_by" }, edge("a", "c")],
			new Map(),
		);
		expect(withLinks.fingerprints.get("d")).toBe(initial.fingerprints.get("d"));
		expect(withLinks.fingerprints.get("c")).not.toBe(initial.fingerprints.get("c"));
		expect(withLinks.suggestions.get("c")?.primary).toBeNull();
	});
	it("人工纠正优先、重试幂等、版本冲突拒绝、恢复自动", () => {
		const doc = emptyLibrary();
		const card = material("t"),
			key = keyOf(card);
		const automatic = { primary: null, secondary: [], source: "local" as const, reason: "未归组" };
		doc.snapshot.members = [{ ...card, ...automatic, key }];
		doc.automatic[key] = automatic;
		const input = { revision: 0, requestId: "a", change: { kind: "create" as const, key, name: "部署验证" } };
		applyCorrection(doc, input, "user");
		applyCorrection(doc, input, "user");
		expect(doc.snapshot.revision).toBe(1);
		expect(memberAdvice(doc, key, automatic).source).toBe("manual");
		expect(() => applyCorrection(doc, { ...input, requestId: "b" }, "user")).toThrow("变化");
		applyCorrection(doc, { revision: 1, requestId: "c", change: { kind: "exclude", key } }, "user");
		expect(memberAdvice(doc, key, automatic).primary).toBeNull();
		applyCorrection(doc, { revision: 2, requestId: "d", change: { kind: "restore", key } }, "user");
		expect(doc.snapshot.members[0]?.source).toBe("local");
	});
	it("次话题不重复，改名后分类仍复用原 ID，快照裁剪不泄露第三端代表任务和边", () => {
		const doc = emptyLibrary();
		const index = new Map();
		const primary = topicByName(index, "列车", ""),
			other = topicByName(index, "协作", "");
		doc.snapshot.topics = [...index.values()];
		doc.snapshot.members = [a, b].map((instanceId) => ({
			...material("t", "t", instanceId),
			key: instanceId,
			primary,
			secondary: [other],
			source: "local",
			reason: "",
		}));
		doc.snapshot.edges = [edge(a, b)];
		applyCorrection(
			doc,
			{ revision: 0, requestId: "a", change: { kind: "move", key: a, topicId: primary, secondary: [other, other] } },
			"user",
		);
		applyCorrection(
			doc,
			{ revision: 1, requestId: "b", change: { kind: "rename", topicId: primary, name: "测试列车" } },
			"user",
		);
		expect(topicByName(index, "列车", "")).toBe(primary);
		const snap = visibleSnapshot(doc.snapshot, new Set([a]));
		expect(snap.members.map((m) => m.secondary)).toEqual([[other]]);
		expect(snap.topics[0]?.representativeKeys).toEqual([a]);
		expect(snap.edges).toEqual([]);
	});
	it("改名后新建旧名保留独立身份，清理远端时保留本机的隐藏自动建议", () => {
		const doc = emptyLibrary();
		const topics = new Map();
		const original = topicByName(topics, "列车", "");
		doc.snapshot.topics = [...topics.values()];
		for (const instanceId of [a, b]) {
			const advice = { primary: original, secondary: [], reason: "自动", source: "ai" as const };
			doc.snapshot.members.push({ ...material("t", "t", instanceId), key: instanceId, ...advice });
			doc.automatic[instanceId] = advice;
			doc.analyzed[instanceId] = "1";
		}
		applyCorrection(
			doc,
			{ revision: 0, requestId: "1", change: { kind: "rename", topicId: original, name: "测试列车" } },
			"local",
		);
		applyCorrection(doc, { revision: 1, requestId: "2", change: { kind: "create", key: a, name: "列车" } }, "local");
		expect(doc.snapshot.members[0]?.primary).not.toBe(original);
		discardPeers(doc, new Set([b]));
		expect(doc.automatic[b]).toBeUndefined();
		expect(doc.analyzed[b]).toBeUndefined();
		applyCorrection(doc, { revision: 2, requestId: "3", change: { kind: "restore", key: a } }, "local");
		expect(visibleSnapshot(doc.snapshot).topics[0]?.name).toBe("测试列车");
	});
	it("迁移历史别名和导入的对称关系按语义去重", () => {
		const first = { ...material("a"), aliases: ["prior"] },
			second = material("b");
		const source = keyOf({ ...first, workspaceId: "prior" }),
			target = keyOf(second);
		const result = normalizeSources([
			{
				cards: [first, second],
				edges: [
					{ ...edge(source, target), symmetric: true },
					{ ...edge(target, keyOf(first)), symmetric: true },
				],
			},
		]);
		expect(result.edges).toHaveLength(1);
	});
	it("暂时隐藏的自动话题仍参与本机同名校验", () => {
		const doc = emptyLibrary();
		const topics = new Map();
		topicByName(topics, "Auth Flow", "");
		doc.snapshot.topics = [...topics.values()];
		doc.snapshot.members = [
			{ ...material("t"), key: a, primary: null, secondary: [], reason: "排除", source: "manual" },
		];
		expect(() =>
			applyCorrection(
				doc,
				{ revision: 0, requestId: "c", change: { kind: "create", key: a, name: "authflow" } },
				"local",
			),
		).toThrow("同名");
	});
	it("自报身份不能代替绑定 grant，角色严格区分", () => {
		const doc = emptyLibrary();
		doc.settings.host = b;
		doc.grants = [{ instanceId: b, issued: "signed", paired: "outgoing" }];
		const principal = {
			grantId: "signed",
			accessorPersistentKanbanInstanceId: b,
			accessorDisplayName: "peer",
			permissionLevel: "read" as const,
		};
		expect(requirePeer(doc, principal, "host")).toBe(b);
		expect(() => requirePeer(doc, principal, "participant")).toThrow();
		expect(() => requirePeer(doc, { ...principal, grantId: "other" }, "host")).toThrow();
	});
});
