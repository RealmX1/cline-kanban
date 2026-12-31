import * as Popover from "@radix-ui/react-popover";
import { Columns3, RotateCcw } from "lucide-react";
import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button";
import { usePagePortal } from "@/hooks/use-page-activity";
import { ResizeHandle } from "@/resize/resize-handle";
import { useResizeDrag } from "@/resize/use-resize-drag";
import { useBooleanLocalStorageValue, useJsonLocalStorageValue, useMeasure, useUnmount } from "@/utils/react-use";

const panels = ["inbox", "detail", "transcript"] as const;
type Panel = (typeof panels)[number];
const names = { inbox: "收件箱", detail: "事项详情", transcript: "原会话" };
const minimum = { inbox: 200, detail: 360, transcript: 280 };
type Widths = Record<Panel, number>;
type Preferences = {
	visible: Panel[];
	ratios: Record<string, Widths>;
};
const defaults: Preferences = { visible: [...panels], ratios: {} };

// 只限制当前窗口下的像素宽度，缩窗、收展不回写用户拖动时的比例。
function panelWidths(visible: Panel[], width: number, ratios?: Widths, legacy = 32): Widths {
	const result: Widths = { inbox: 0, detail: 0, transcript: 0 };
	const inbox = visible.includes("inbox") ? Math.min(width * 0.21, 272) : 0;
	const transcript = visible.includes("transcript")
		? (width * (Number.isFinite(legacy) ? Math.min(45, Math.max(24, legacy)) : 32)) / 100
		: 0;
	const basis =
		ratios && visible.every((p) => Number.isFinite(ratios[p]) && ratios[p] > 0)
			? ratios
			: { inbox, detail: width - inbox - transcript, transcript };
	const remaining = new Set(visible);
	let available = width;
	// 先固定达到最小宽度的栏，再按比例分配剩余空间。
	while (remaining.size) {
		const weight = [...remaining].reduce((sum, p) => sum + basis[p], 0);
		const size = (p: Panel) => (available * basis[p]) / weight;
		const small = [...remaining].find((p) => size(p) < minimum[p]);
		if (!small || remaining.size === 1) {
			for (const p of remaining) result[p] = size(p);
			break;
		}
		result[small] = minimum[small];
		available -= result[small];
		remaining.delete(small);
	}
	return result;
}

export function useCockpitLayout(wide: boolean, mobile: boolean) {
	const [legacySize, setLegacySize] = useJsonLocalStorageValue("cockpit.transcript.width", 32);
	const [legacyClosed, setLegacyClosed] = useBooleanLocalStorageValue("cockpit.transcript.collapsed", false);
	const [saved, save] = useJsonLocalStorageValue<Preferences>("cockpit.layout", {
		visible: legacyClosed ? ["inbox", "detail"] : [...panels],
		ratios: {},
	});
	const [measure, { width }] = useMeasure<HTMLElement>();
	const [overlay, setOverlay] = useState(false);
	const reveal = useCallback(() => {
		save((previous) => {
			if (!Array.isArray(previous.visible) || previous.visible.includes("detail")) return previous;
			return { ...previous, visible: [...previous.visible, "detail"] };
		});
	}, [save]);
	const available = panels.filter((p) => p !== "transcript" || wide);
	const selected = panels.filter((p) => Array.isArray(saved.visible) && saved.visible.includes(p));
	const actual = selected.length ? selected : defaults.visible;
	const visible = available.filter((p) => actual.includes(p));
	if (!visible.length) visible.push("detail");
	const only = visible.length === 1;
	const key = visible.join("-");
	const total = (width || Math.min(window.innerWidth, 1680)) - visible.length + 1;
	const [preview, setPreview] = useState<{ key: string; widths: Widths }>();
	const ratios = saved.ratios?.[key] ?? saved.ratios?.[panels.join("-")];
	const sizes = preview?.key === key ? preview.widths : panelWidths(visible, total, ratios, legacySize);

	function toggle(p: Panel) {
		if (only && visible.includes(p)) return;
		setPreview(undefined);
		save({
			...saved,
			visible: panels.filter((v) => {
				if (v === "transcript" && !wide) return actual.includes(v);
				return visible.includes(v) !== (p === v);
			}),
		});
	}
	function reset() {
		setLegacySize(32);
		setLegacyClosed(false);
		setPreview(undefined);
		save(defaults);
	}

	function separator(left: Panel) {
		const index = visible.indexOf(left);
		const right = visible[index + 1];
		if (mobile || index < 0 || !right) return null;
		const pair = sizes[left] + sizes[right];
		const min = minimum[left];
		const max = pair - minimum[right];
		const drag = (delta: number, commit: boolean) => {
			const value = Math.max(min, Math.min(max, sizes[left] + delta));
			if (value === sizes[left]) return setPreview(undefined);
			const widths = { ...sizes, [left]: value, [right]: pair - value };
			if (!commit) return setPreview({ key, widths });
			setPreview(undefined);
			save((prev) => ({ ...prev, ratios: { ...prev.ratios, [key]: widths } }));
		};
		return (
			<Divider
				key={`${key}-${left}-${total}`}
				name={`调整${names[left]}和${names[right]}宽度`}
				move={drag}
				step={total * 0.02}
				cancel={() => setPreview(undefined)}
				value={sizes[left]}
				min={min}
				max={max}
			/>
		);
	}

	const transcript = wide ? visible.includes("transcript") : overlay;
	return {
		measure,
		sizes,
		separator,
		only,
		visible,
		available,
		toggle,
		reset,
		reveal,
		transcript,
		toggleTranscript: () => (wide ? toggle("transcript") : setOverlay((open) => !open)),
	};
}

function Divider({
	name,
	move,
	cancel,
	value,
	step,
	min,
	max,
}: {
	name: string;
	move: (delta: number, commit: boolean) => void;
	cancel: () => void;
	value: number;
	step: number;
	min: number;
	max: number;
}) {
	const { startDrag, startTouchDrag, isDragging } = useResizeDrag();
	// 调整中窗口跨断点或切换栏位时丢弃预览。
	useUnmount(cancel);
	const events = (start: number) => ({
		axis: "x" as const,
		onMove: (x: number) => move(x - start, false),
		onEnd: (x: number) => move(x - start, true),
		onCancel: cancel,
	});
	return (
		<ResizeHandle
			orientation="vertical"
			ariaLabel={name}
			title="拖动或用左右方向键调整宽度"
			hitArea={5}
			tabIndex={0}
			ariaValueNow={Math.round(value)}
			ariaValueMin={min}
			ariaValueMax={Math.round(max)}
			ariaValueText={`${Math.round(value)} 像素`}
			showBaseLine={false}
			className={`after:absolute after:top-1/2 after:-left-px after:h-10 after:w-[3px] after:-translate-y-1/2 after:rounded-full after:bg-text-secondary hover:bg-accent focus-visible:bg-accent ${isDragging ? "bg-accent" : "bg-border-bright"}`}
			onMouseDown={(e) => {
				if (e.button === 0) startDrag(e, { ...events(e.clientX), cursor: "ew-resize" });
			}}
			onTouchStart={(e) => {
				const touch = e.changedTouches[0];
				if (touch) startTouchDrag(e, events(touch.clientX));
			}}
			onKeyDown={(e) => {
				if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
				e.preventDefault();
				move(e.key === "ArrowLeft" ? -step : step, true);
			}}
		/>
	);
}

export function LayoutMenu({ layout }: { layout: ReturnType<typeof useCockpitLayout> }) {
	const portal = usePagePortal();
	return (
		<Popover.Root>
			<Popover.Trigger asChild>
				<Button
					aria-label="布局"
					title="布局"
					variant="ghost"
					className="min-h-11 min-w-11"
					icon={<Columns3 size={17} />}
				/>
			</Popover.Trigger>
			<Popover.Portal container={portal}>
				<Popover.Content
					align="end"
					sideOffset={4}
					collisionPadding={6}
					className="z-50 w-52 rounded-xl border border-border-bright bg-surface-1 p-2 text-sm shadow-xl"
				>
					{layout.available.map((p) => {
						const shown = layout.visible.includes(p);
						return (
							<Button
								key={p}
								variant="ghost"
								aria-label={`${shown ? "收起" : "展开"}${names[p]}`}
								aria-pressed={shown}
								disabled={shown && layout.only}
								className="min-h-11 w-full justify-between"
								onClick={() => layout.toggle(p)}
							>
								<span>{names[p]}</span>
								<span className="text-xs text-text-secondary">{shown ? "收起" : "展开"}</span>
							</Button>
						);
					})}
					<Button
						variant="ghost"
						className="min-h-11 w-full justify-start border-t border-border"
						onClick={layout.reset}
						icon={<RotateCcw size={15} />}
					>
						恢复默认布局
					</Button>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
