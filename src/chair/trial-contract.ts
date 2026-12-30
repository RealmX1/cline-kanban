import { z } from "zod";
export const trialAction = z
	.object({
		action: z.enum([
			"readOnly",
			"start",
			"sign",
			"freeze",
			"stop",
			"end",
			"reconsider",
			"confirmChange",
			"keepChange",
		]),
		inputId: z.string().uuid().optional(),
		selectionId: z.string().uuid().optional(),
		revision: z.string().uuid(),
		ticket: z.string().max(128).optional(),
	})
	.strict()
	.refine((input) => {
		const choice = input.action === "confirmChange" || input.action === "keepChange";
		return (
			(choice || input.action === "reconsider") === !!input.inputId &&
			choice === !!input.selectionId &&
			(!choice || input.ticket === undefined)
		);
	});
export const trialTarget = z
	.object({
		workspaceId: z.string().min(1).max(128),
		taskId: z.string().min(1).max(128),
		taskCreatedAtEpochMs: z.number().int().positive(),
	})
	.strict();
export type TrialView = {
	mode: "off" | "readOnly" | "chat" | "paused" | "active" | "ended" | "ending";
	revision: string;
	stopRevision: string;
	title: string;
	createdAt: number;
	ticket?: string;
	basis?: string;
	reason?: string;
	questionsOnly?: true;
	busy: boolean;
	retryFreeze?: boolean;
	deliveries: string[];
	reports: string[];
	candidate: string;
	received?: boolean;
};

export interface TrialApi {
	conversationStartRevision(): string | null;
	startConversation(revision: string): Promise<void>;
	invalidatePreview(): void;
	status(session: string, target?: z.infer<typeof trialTarget>): Promise<TrialView | null>;
	act(session: string, input: z.infer<typeof trialAction>): Promise<TrialView | null>;
}
