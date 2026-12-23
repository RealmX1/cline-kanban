import { z } from "zod";
import { choice } from "./topics";

// 只传推理所需的数据，不透传运行时上下文、本人会话、凭证或调用目标。
const id = z.string().uuid();
const text = z.string().max(65536);
const opening = z.strictObject({
	longTerm: text,
	shortTerm: text,
	gaps: z.array(text),
	decisions: z.array(
		z.strictObject({
			reference: text,
			status: text,
			content: text,
			quote: text,
			source: text,
			date: text,
		}),
	),
	asOf: text,
});
export const inference = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("choose"), text }),
	z.strictObject({ kind: z.literal("pick"), catalog: z.string().max(120000), question: text }),
	z.strictObject({ kind: z.literal("seed") }),
	z.strictObject({
		kind: z.literal("interpret"),
		text,
		subject: text.nullable(),
		cancelled: z.array(text),
		context: text,
	}),
	z.strictObject({ kind: z.literal("turn"), text, threadId: id.optional(), forkFrom: id.optional(), opening }),
	z.strictObject({ kind: z.literal("read"), text, threadId: id }),
]);
export const modelRequest = z.union([z.strictObject({ id, request: inference }), z.strictObject({ cancel: id })]);
const searchTerms = z.array(z.string().min(1).max(80)).max(4);
const parts = {
	terms: searchTerms.optional(),
	question: text.optional(),
	proposal: z.string().max(500).optional(),
	asksProgress: z.boolean().optional(),
};
export const interpretationResult = z.union([
	z.strictObject({ kind: z.enum(["issue", "revise", "withdraw"]), quote: text, ...parts }),
	z.strictObject({ kind: z.enum(["clarify", "unrelated", "continue"]), ...parts }),
	z.strictObject({
		kind: z.literal("lookup"),
		terms: searchTerms,
		asksProgress: z.boolean().optional(),
	}),
]);
const ids = z.array(z.string().max(64)).max(12);
export const lookupSelection = z.strictObject({
	decisions: ids,
	words: ids,
	cards: ids,
	phrases: z.array(z.string().max(256)).max(12),
});
export const modelResponse = z.union([
	z.strictObject({ ready: z.literal(true) }),
	z.strictObject({ id, threadId: id, turnId: text.min(1) }),
	z.strictObject({ id, failed: z.literal(true) }),
	z.strictObject({ id, value: z.union([text, choice, interpretationResult, lookupSelection, z.null()]) }),
]);
export type ModelResponse = z.infer<typeof modelResponse>;
export type ModelRequest = z.infer<typeof inference>;
