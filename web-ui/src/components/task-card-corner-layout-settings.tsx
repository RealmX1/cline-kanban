import { useContext, useId } from "react";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import {
	CARD_CORNERS,
	CARD_MARKERS,
	type CardCorner,
	type CardMarker,
	DEFAULT_CARD_CORNER_LAYOUT,
	TaskCardCornerLayoutContext,
} from "@/resize/task-card-corner-layout";

const cornerNames = { topLeft: "左上", topRight: "右上", bottomLeft: "左下", bottomRight: "右下" };
const markerNames = {
	pinned: "已置顶",
	manual: "手动创建",
	unread_handoff: "未读交接消息",
	running: "运行 / 静默",
	off: "关闭",
};

export function TaskCardCornerLayoutSettings() {
	const id = useId();
	const { layout, setLayout } = useContext(TaskCardCornerLayoutContext);
	function changeMarker(corner: CardCorner, marker: CardMarker) {
		const next = { ...layout, [corner]: marker };
		const previous = CARD_CORNERS.find((other) => layout[other] === marker);
		if (marker !== "off" && previous) next[previous] = layout[corner];
		setLayout(next);
	}
	return (
		<fieldset className="mb-4 min-w-0 rounded-md border border-border p-3">
			<legend className="px-1 text-[13px] font-medium text-text-primary">任务卡片角标</legend>
			<div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
				{CARD_CORNERS.map((corner) => (
					<label
						htmlFor={id + corner}
						key={corner}
						className="flex items-center gap-2 text-xs text-text-secondary"
					>
						<span className="shrink-0">{cornerNames[corner]}</span>
						<NativeSelect
							id={id + corner}
							size="sm"
							fill
							value={layout[corner]}
							aria-label={`${cornerNames[corner]}角标`}
							onChange={(event) => changeMarker(corner, event.target.value as CardMarker)}
						>
							{CARD_MARKERS.map((marker) => (
								<option key={marker} value={marker}>
									{markerNames[marker]}
								</option>
							))}
						</NativeSelect>
					</label>
				))}
			</div>
			<div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-text-secondary">
				选择已使用的角标会交换位置。
				<Button size="sm" onClick={() => setLayout(DEFAULT_CARD_CORNER_LAYOUT)}>
					恢复默认角标
				</Button>
			</div>
		</fieldset>
	);
}
