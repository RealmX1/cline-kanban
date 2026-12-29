import { z } from "zod";
import type { Exchange } from "./conversation";

export const topic = z
	.object({ id: z.string().uuid(), label: z.string().min(1).max(32), thread: z.string().uuid() })
	.strict();
export type Topic = z.infer<typeof topic>;
export const brief = z
	.object({
		title: z.string().trim().min(1).max(80),
		goal: z.string().trim().min(1).max(1500),
		observations: z.string().trim().min(1).max(1500),
		decisions: z.string().trim().min(1).max(1500),
		pending: z.string().trim().min(1).max(1500),
		rejected: z.string().trim().min(1).max(1500),
		acceptance: z.string().trim().min(1).max(1500),
	})
	.strict();
export const requestCard = z
	.object({
		topicId: z.string().uuid(),
		change: z.string().uuid(),
		cursor: z.number().int().nonnegative(),
		revision: z.number().int().nonnegative(),
		brief: brief.optional(),
		draft: z.string().max(6000).optional(),
	})
	.strict();
export type CardRequest = z.infer<typeof requestCard>;
export const reservation = z
	.object({
		id: z.string().uuid(),
		subject: topic,
		revision: z.number().int().positive(),
		history: z.array(brief),
		draft: z.string(),
		phase: z.enum(["reserved", "copied", "registering", "ready"]),
		cardId: z.string().optional(),
		createdAt: z.number().optional(),
		fingerprint: z.string().optional(),
		excluded: z.array(z.string()).optional(),
		nativeHash: z.string().optional(),
		targetHash: z.string().optional(),
		segment: z
			.string()
			.regex(/^snapshot-[a-zA-Z0-9]+$/u)
			.optional(),
		failure: z.string().optional(),
		draftSaved: z.boolean().optional(),
		conflict: z.boolean().optional(),
	})
	.strict();
export type Reservation = z.infer<typeof reservation>;
// 更正仅在回合落定后生效。连续更正时从后往前传递最终归属。
export function ownership(messages: Exchange[]) {
	const byInput = new Map<string, string | undefined>();
	for (const m of [...messages].reverse()) {
		if (!byInput.has(m.inputId)) byInput.set(m.inputId, m.topic?.id);
		if (m.corrects && m.inputStatus === "completed") byInput.set(m.corrects, byInput.get(m.inputId));
	}
	return byInput;
}
export function openTopics(messages: Exchange[]) {
	const owners = ownership(messages);
	const topics = new Map<string, Topic>();
	for (const m of messages) if (m.topic && owners.get(m.inputId) === m.topic.id) topics.set(m.topic.id, m.topic);
	for (const m of messages) if (m.handoff) topics.delete(m.handoff.subject.id);
	return topics;
}

export const choice = z
	.object({
		route: z.enum(["main", "new", "continue"]),
		id: z.string(),
		label: z.string(),
		correctPrevious: z.boolean(),
	})
	.strict();
export type Choice = z.infer<typeof choice>;

export function routeRequest(messages: Exchange[], text: string) {
	const active = openTopics(messages);
	const recent = messages
		.filter((m) => !m.program)
		.slice(-8)
		.map((m) => ({
			topic: m.topic?.id ?? "main",
			text: m.text.slice(0, 200),
			reply: m.lookup ? undefined : m.reply?.slice(0, 160),
		}));
	return JSON.stringify({ topics: Array.from(active.values(), ({ id, label }) => ({ id, label })), recent, text });
}

export function selectTopic(messages: Exchange[], input: Exchange, decision?: Choice) {
	const active = openTopics(messages);
	if (input.replyTo) {
		const target = messages.find((m) => m.inputId === input.replyTo);
		if (!target?.topic || !active.has(target.topic.id)) return {};
		return { current: active.get(target.topic.id) };
	}
	if (decision?.route === "new" && decision.label.trim() && decision.label.length <= 32)
		return { label: decision.label.trim() };
	if (decision?.route !== "continue" || !active.has(decision.id)) return {};
	const prior = messages.at(-1);
	const correction =
		decision.correctPrevious &&
		!prior?.program &&
		prior?.inputStatus === "completed" &&
		prior.topic?.id !== decision.id &&
		(!prior.topic || active.has(prior.topic.id))
			? prior.inputId
			: undefined;
	return { current: active.get(decision.id), correction };
}
