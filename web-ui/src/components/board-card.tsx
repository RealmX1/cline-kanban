import { Draggable } from "@hello-pangea/dnd";
import { memo } from "react";
import { TaskCardBody, type TaskCardBusinessProps } from "@/components/task-card-body";
import { isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer } from "@/utils/peer-task-claim-card-presentation";

/**
 * 看板内的可拖任务卡：把卡体（`TaskCardBody`）包进 `@hello-pangea/dnd` 的 `<Draggable>`，
 * 并把 `provided`/`snapshot` 装配成注入式 `drag` 绑定下传。
 *
 * 所有展示/交互逻辑与「拖拽中 portal 到 body」都在 `TaskCardBody` 内；此处只做 DnD 适配。
 * 卡体因此与 `<Draggable>` 解耦，可被 Focus View 浮动钉住条以非拖拽克隆形式复用
 * （同一 `draggableId` 不会重复出现在 DnD 上下文里）。
 */
export const BoardCard = memo(function BoardCard({
	index,
	compactRowWithExpandableDetails,
	draggableId,
	isDragDisabled = false,
	taskCardOwnedByOtherProjectWorkspaceId,
	...businessProps
}: TaskCardBusinessProps & {
	index: number;
	compactRowWithExpandableDetails?: boolean;
	// 同源项目合成看板里其他设备的卡：card 是原卡（真实任务号，动作按它执行），拖拽与 DOM 身份用合成后的复合 ID。
	draggableId?: string;
	isDragDisabled?: boolean;
	taskCardOwnedByOtherProjectWorkspaceId?: string | null;
}): React.ReactElement {
	return (
		<Draggable
			draggableId={draggableId ?? businessProps.card.id}
			index={index}
			// 迁移进行中（两侧都被围栏）与已迁出的卡不能拖：列位置由迁移流程固定，整板保存也会改回原列。
			isDragDisabled={
				isDragDisabled || isTaskCardExecutionWithheldByPeerInstanceOwnershipTransfer(businessProps.card)
			}
		>
			{(provided, snapshot) => (
				<TaskCardBody
					{...businessProps}
					taskCardOwnedByOtherProjectWorkspaceId={taskCardOwnedByOtherProjectWorkspaceId}
					canonicalDomIdentityTaskKey={draggableId}
					compactRowWithExpandableDetails={compactRowWithExpandableDetails}
					drag={{
						innerRef: provided.innerRef,
						draggableProps: provided.draggableProps,
						dragHandleProps: provided.dragHandleProps,
						isDragging: snapshot.isDragging,
						draggableStyle: provided.draggableProps.style,
					}}
				/>
			)}
		</Draggable>
	);
});
