import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
	type TaskTopic,
	type TaskTopicMembership,
	type TaskTopicSnapshot,
	type TopicCorrection,
	taskTopicMembershipSchema,
	taskTopicSnapshotSchema,
	topicConfigurationSchema,
} from "../core/task-topics-contract";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "../peer-kanban-instance-access/peer-kanban-instance-access-json-document-store";
import { type Advice, normalizeTopicName } from "./classification";
import { digest } from "./material";

const adviceSchema = taskTopicMembershipSchema.pick({ primary: true, secondary: true, source: true, reason: true });
const overrideSchema = adviceSchema.extend({ source: z.literal("manual") });
export type TaskTopicOverride = z.infer<typeof overrideSchema>;
const grantSchema = z.object({ instanceId: z.string(), issued: z.string(), paired: z.string() });
const librarySchema = z.object({
	settings: topicConfigurationSchema,
	grants: z.array(grantSchema),
	snapshot: taskTopicSnapshotSchema,
	cache: taskTopicSnapshotSchema.nullable(),
	automatic: z.record(z.string(), adviceSchema),
	overrides: z.record(z.string(), overrideSchema),
	analyzed: z.record(z.string(), z.string()),
	requests: z.array(z.string()),
	generation: z.number(),
	verifiedClaims: z.record(z.string(), z.string()).default({}),
});
export type Library = z.infer<typeof librarySchema>;
export function emptyLibrary(): Library {
	return {
		settings: { host: null, participants: [] },
		grants: [],
		snapshot: {
			revision: 0,
			updatedAt: 0,
			topics: [],
			members: [],
			edges: [],
			enabled: false,
			paused: false,
			pending: 0,
			warning: null,
		},
		cache: null,
		automatic: {},
		overrides: {},
		analyzed: {},
		requests: [],
		generation: 0,
		verifiedClaims: {},
	};
}
export const store = createPeerKanbanInstanceAccessJsonDocumentStore({
	schema: librarySchema,
	fileName: "task-topics.json",
	createDefault: emptyLibrary,
});
export function topicIndex(snapshot: TaskTopicSnapshot) {
	return new Map(snapshot.topics.map((t) => [t.id, t]));
}
export function withRepresentatives(topics: Map<string, TaskTopic>, members: TaskTopicMembership[]) {
	const used = new Set<string>();
	for (const topic of topics.values()) topic.representativeKeys = [];
	for (const member of members)
		for (const id of [member.primary, ...member.secondary]) {
			if (!id) continue;
			used.add(id);
			const topic = topics.get(id);
			if (topic && topic.representativeKeys.length < 3) topic.representativeKeys.push(member.key);
		}
	return [...topics.values()].filter((t) => used.has(t.id) || t.renamed);
}
export function visibleSnapshot(
	snapshot: TaskTopicSnapshot,
	allowed?: Set<string>,
	keepNamed = false,
): TaskTopicSnapshot {
	const members = allowed ? snapshot.members.filter((m) => allowed.has(m.instanceId)) : snapshot.members;
	const keys = new Set(members.map((m) => m.key));
	const topics = withRepresentatives(new Map(snapshot.topics.map((t) => [t.id, { ...t }])), members).filter(
		(t) => t.representativeKeys.length > 0 || (keepNamed && t.renamed),
	);
	return {
		...snapshot,
		members,
		topics,
		edges: snapshot.edges.filter((e) => keys.has(e.source) && keys.has(e.target)),
	};
}
// 展示投影不能写回库。人工覆盖仍可能恢复到暂时没有可见成员的自动话题。
export function discardPeers(doc: Library, removed: Set<string>) {
	if (!removed.size) return;
	const keys = new Set(doc.snapshot.members.filter((m) => removed.has(m.instanceId)).map((m) => m.key));
	const retained = new Set<string>();
	const discarded = new Set<string>();
	for (const member of doc.snapshot.members) {
		const key = member.key;
		for (const advice of [member, doc.automatic[key], doc.overrides[key]])
			if (advice) {
				for (const id of [advice.primary, ...advice.secondary])
					if (id) (keys.has(key) ? discarded : retained).add(id);
			}
		if (keys.has(key)) {
			delete doc.automatic[key];
			delete doc.overrides[key];
			delete doc.analyzed[key];
		}
	}
	for (const [stamp, key] of Object.entries(doc.verifiedClaims)) if (keys.has(key)) delete doc.verifiedClaims[stamp];
	doc.snapshot.members = doc.snapshot.members.filter((m) => !keys.has(m.key));
	doc.snapshot.edges = doc.snapshot.edges.filter((e) => !keys.has(e.source) && !keys.has(e.target));
	doc.snapshot.topics = doc.snapshot.topics
		.filter((t) => retained.has(t.id) || !discarded.has(t.id))
		.map((t) => ({ ...t, representativeKeys: t.representativeKeys.filter((k) => !keys.has(k)) }));
}
export function commitSnapshot(doc: Library, next: TaskTopicSnapshot) {
	if (digest(doc.snapshot) === digest(next)) return false;
	doc.snapshot = { ...next, updatedAt: Date.now(), revision: doc.snapshot.revision + 1 };
	return true;
}
export function applyCorrection(doc: Library, input: TopicCorrection, actor: string, allowed?: Set<string>) {
	const request = digest([actor, input.requestId]);
	if (doc.requests.includes(request)) return;
	const snapshot = doc.snapshot;
	if (snapshot.revision !== input.revision)
		throw new TRPCError({ code: "CONFLICT", message: "话题已变化，请刷新后重试" });
	const { change } = input;
	const topics = topicIndex(snapshot);
	const visible = visibleSnapshot(snapshot, allowed, !allowed);
	const names = allowed ? visible.topics : snapshot.topics;
	const hasTopic = (id: string) => visible.topics.some((t) => t.id === id);
	const missing = () => new TRPCError({ code: "BAD_REQUEST", message: "任务或话题已不可用" });
	if (change.kind === "rename") {
		const topic = topics.get(change.topicId);
		if (!topic || !hasTopic(change.topicId)) throw missing();
		if (names.some((t) => t.id !== topic.id && normalizeTopicName(t.name) === normalizeTopicName(change.name)))
			throw new TRPCError({ code: "CONFLICT", message: "已有同名话题" });
		topic.name = change.name;
		topic.renamed = true;
	} else {
		const member = visible.members.find((m) => m.key === change.key);
		if (!member) throw missing();
		if (change.kind === "restore") {
			delete doc.overrides[member.key];
			Object.assign(
				member,
				doc.automatic[member.key] ?? { primary: null, secondary: [], reason: "等待自动归组", source: "local" },
			);
		} else {
			if (change.kind === "move" && (!hasTopic(change.topicId) || change.secondary?.some((id) => !hasTopic(id))))
				throw missing();
			let primary = change.kind === "move" ? change.topicId : null;
			if (change.kind === "create") {
				if (names.some((t) => normalizeTopicName(t.name) === normalizeTopicName(change.name)))
					throw new TRPCError({ code: "CONFLICT", message: "已有同名话题，请直接选择" });
				primary = digest(["manual", request]);
				topics.set(primary, {
					id: primary,
					name: change.name,
					goal: "人工创建",
					renamed: true,
					representativeKeys: [],
				});
			}
			const secondary =
				change.kind === "move" ? [...new Set(change.secondary ?? [])].filter((i) => i !== primary) : [];
			const advice: TaskTopicOverride = {
				primary,
				secondary,
				source: "manual",
				reason: primary ? "人工指定话题" : "已排除自动归组",
			};
			doc.overrides[member.key] = advice;
			Object.assign(member, advice);
		}
	}
	snapshot.topics = [...topics.values()];
	snapshot.revision++;
	snapshot.updatedAt = Date.now();
	doc.requests = [...doc.requests.slice(-255), request];
}
export function memberAdvice(doc: Library, key: string, automatic: Advice): Advice {
	return doc.overrides[key] ?? automatic;
}
