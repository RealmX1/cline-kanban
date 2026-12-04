// 迟到改判的 IO 接线：原生接受输入应用之后，若它没有被任何实时回执认领，就在本会话的 Queue 里找唯一一条
// 「可能已送达」的投递，把它改判为送达（经既有的 settleManagedTaskPromptDelivery 迟到路径，保留原失败回执；
// 注入账本由队列写盘后的镜像同步）。判据见 src/core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery.ts。
import type { QueuedTaskPromptDeliveryEntry } from "../core/api-contract";
import {
	type LateNativeAcceptanceOfManagedPromptDelivery,
	selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance,
} from "../core/late-native-acceptance-of-unconfirmed-managed-prompt-delivery";
import {
	MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
	settleManagedTaskPromptDelivery,
} from "../state/managed-task-prompt-delivery-coordinator";
import { readWorkspaceQueuedTaskPromptDeliverySnapshot } from "../state/queued-task-prompt-delivery-store";

export async function confirmUnconfirmedManagedPromptDeliveryFromLateNativeAcceptance(
	input: LateNativeAcceptanceOfManagedPromptDelivery & {
		workspaceId: string;
		conversationSessionId: string;
		acceptedNativeAgentTurnIsInProgress?: boolean;
	},
): Promise<QueuedTaskPromptDeliveryEntry | null> {
	const snapshot = await readWorkspaceQueuedTaskPromptDeliverySnapshot(input.workspaceId);
	const entry = selectUnconfirmedManagedPromptDeliveryProvenByLateNativeAcceptance(
		snapshot.entriesByTaskId[input.conversationSessionId] ?? [],
		input,
		MANAGED_TASK_PROMPT_DELIVERY_CONFIRMATION_OBSERVATION_BUDGET_MS,
	);
	if (!entry) return null;
	const changed = await settleManagedTaskPromptDelivery({
		workspaceId: input.workspaceId,
		taskId: input.conversationSessionId,
		deliveryId: entry.queueEntryId,
		receipt: {
			status:
				input.acceptedNativeAgentTurnIsInProgress === true
					? "delivered_queued_behind_active_agent_turn"
					: "delivered_and_submit_confirmed",
			reason: null,
		},
		// 读取与落定之间条目被重排或替换时不改判，避免把证据记到另一条投递上。
		expectedRegisteredEntry: entry,
	});
	// 只有确实改判了才算认领这条原生输入；读取与落定之间被别处改动时什么都没发生。
	return changed ? entry : null;
}
