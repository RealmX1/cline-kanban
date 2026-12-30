import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { TrialApi } from "../chair/trial-contract";
import type { ConversationConnection } from "../chief-of-staff/connection";
import { type ConversationInput, conversationView, submission } from "../chief-of-staff/conversation";
import type { CockpitService } from "../core/api-contract";

export const snapshotInput = z.strictObject({ inputId: z.uuid().optional() });
export const waitInput = z.strictObject({ after: z.string().min(1).max(128) });
export const stopInput = z.strictObject({ inputId: z.uuid(), turnId: z.string().min(1).max(256).optional() });

export const conversationOperation = z.discriminatedUnion("name", [
	z.strictObject({ name: z.literal("conversationSnapshot"), input: snapshotInput }),
	z.strictObject({ name: z.literal("conversationWait"), input: waitInput }),
	z.strictObject({ name: z.literal("conversationSend"), input: submission }),
	z.strictObject({ name: z.literal("conversationStop"), input: stopInput }),
	z.strictObject({ name: z.literal("conversationStart"), input: z.strictObject({ revision: z.uuid() }) }),
]);
export const conversationResponses = {
	conversationSnapshot: z.union([conversationView, z.strictObject({ startRevision: z.uuid().nullable() })]),
	conversationWait: z.string().min(1).max(128).nullable(),
	conversationSend: conversationView,
	conversationStop: conversationView,
	conversationStart: z.literal(true),
};

export type ConversationHost = { trial?: TrialApi; chiefConversation?: ConversationConnection };

export async function sendConversation(
	{ chiefConversation, trial }: ConversationHost,
	cockpit: CockpitService,
	input: ConversationInput,
	session: string,
	openedFromInstanceId?: string,
) {
	if (!chiefConversation) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
	// 引用只指向主持端。题面、答案和操作权限均不随消息提交。
	const check = async () => {
		if (input.itemRef) {
			const item = await cockpit.getItem(input.itemRef);
			if (
				!item ||
				item.source === "conflict" ||
				item.revision !== input.itemRef.revision ||
				item.occurrenceId !== input.itemRef.occurrenceId ||
				(item.questionId ?? undefined) !== input.itemRef.questionId
			)
				return false;
		}
		if (input.conflictRef) {
			const item = await cockpit.getConflict(input.conflictRef);
			if (
				!item ||
				item.revision !== input.conflictRef.revision ||
				(input.conflictRef.partId && !item.evidence.some((e) => e.partId === input.conflictRef?.partId))
			)
				return false;
		}
		return true;
	};
	const accepted = await chiefConversation.send(input, session, check, openedFromInstanceId);
	trial?.invalidatePreview();
	return accepted;
}

export async function serveConversation(
	host: ConversationHost,
	cockpit: CockpitService,
	request: z.output<typeof conversationOperation>,
	session: string,
	origin: string,
	signal?: AbortSignal,
) {
	const { trial, chiefConversation: connection } = host;
	if (!trial) throw new TRPCError({ code: "FORBIDDEN" });
	switch (request.name) {
		case "conversationSnapshot":
			return connection?.snapshot(request.input.inputId) ?? { startRevision: trial.conversationStartRevision() };
		case "conversationStart":
			await trial.startConversation(request.input.revision);
			return true;
		case "conversationWait":
			return connection?.wait(request.input.after, signal) ?? null;
		case "conversationSend":
			return sendConversation(host, cockpit, request.input, session, origin);
		case "conversationStop":
			if (!connection) throw new TRPCError({ code: "SERVICE_UNAVAILABLE" });
			return connection.stop(request.input.inputId, request.input.turnId);
	}
}
