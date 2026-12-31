import { ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/** 用外层总宽度判断溢出，避免翻页按钮自身的宽度使它们在窗口放大后无法消失。 */
const scrollArea =
	"min-w-0 flex-1 overflow-x-auto overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

export function TopBarActionStrip({ navigation, children }: { navigation?: ReactNode; children: ReactNode }) {
	const track = useRef<HTMLDivElement>(null);
	const nav = useRef<HTMLDivElement>(null);
	const [compact, setCompact] = useState(false);
	const frame = useRef<HTMLDivElement>(null);
	const viewport = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const [edges, setEdges] = useState({ overflow: false, start: true, end: true });
	useLayoutEffect(() => {
		const parent = frame.current;
		const scroller = compact ? track.current : viewport.current;
		const leading = nav.current;
		const row = content.current;
		if (!parent || !scroller || !row || !leading) return;
		const measure = () => {
			// 以各组固有宽度判断双列能否容纳，排除右侧自动外边距和翻页按钮。
			const column = row.querySelector<HTMLElement>("[data-short-column]");
			if (column) {
				const css = getComputedStyle(row);
				const groups = Array.from(row.children);
				const occupied =
					leading.getBoundingClientRect().width +
					groups.reduce((n, el) => n + el.getBoundingClientRect().width, 0) +
					(parseFloat(css.paddingLeft) || 0) +
					(parseFloat(css.paddingRight) || 0) +
					(groups.length - 1) * (parseFloat(css.columnGap) || 0);
				const extra =
					getComputedStyle(column).position === "absolute"
						? column.getBoundingClientRect().width +
							(parseFloat(getComputedStyle(column.parentElement ?? column).columnGap) || 0)
						: 0;
				const visible =
					occupied + extra + (row.hasAttribute("data-dual") ? 0 : 2) <= parent.getBoundingClientRect().width;
				if (row.hasAttribute("data-dual") !== visible) row.toggleAttribute("data-dual", visible);
			} else row.removeAttribute("data-dual");
			const overflow = leading.offsetWidth + row.scrollWidth > parent.clientWidth + 1;
			// 预留两个翻页按钮和至少一个常用操作的宽度，侧栏改变时不重新挂载导航。
			setCompact(parent.clientWidth - leading.offsetWidth < 200);
			const start = scroller.scrollLeft <= 1;
			const end = scroller.scrollLeft + scroller.clientWidth >= scroller.scrollWidth - 1;
			setEdges((old) =>
				old.overflow === overflow && old.start === start && old.end === end ? old : { overflow, start, end },
			);
		};
		measure();
		const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
		observer?.observe(parent);
		observer?.observe(leading);
		observer?.observe(scroller);
		observer?.observe(row);
		const observeGroups = () => {
			for (const child of row.children) observer?.observe(child);
		};
		observeGroups();
		const changes = new MutationObserver(() => {
			observeGroups();
			measure();
		});
		changes.observe(row, { childList: true });
		scroller.addEventListener("scroll", measure);
		return () => {
			changes.disconnect();
			observer?.disconnect();
			scroller.removeEventListener("scroll", measure);
		};
	}, [compact]);
	const arrow = (left: boolean) =>
		edges.overflow ? (
			<Button
				variant="ghost"
				size="sm"
				className="shrink-0 px-1!"
				aria-label={left ? "向左查看顶栏操作" : "向右查看顶栏操作"}
				icon={left ? <ChevronLeft size={14} /> : <ChevronRight size={14} />}
				disabled={left ? edges.start : edges.end}
				onClick={() => {
					const el = compact ? track.current : viewport.current;
					if (el) el.scrollBy({ left: (left ? -1 : 1) * Math.max(48, el.clientWidth - 60) });
				}}
			/>
		) : null;
	return (
		<div ref={frame} className="@container/topbar flex h-full min-w-0 flex-1 items-center">
			{arrow(true)}
			<div
				ref={track}
				className={compact ? scrollArea : "min-w-0 flex-1"}
				data-top-bar-scroll={compact ? "" : undefined}
				onFocusCapture={(event) => {
					const scroller = compact ? track.current : viewport.current;
					if (!scroller?.contains(event.target)) return;
					const box = event.target.getBoundingClientRect();
					const bounds = scroller.getBoundingClientRect();
					if (box.left < bounds.left || box.right > bounds.right)
						event.target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
				}}
			>
				<div className={compact ? "flex w-max items-center" : "flex items-center"}>
					<div ref={nav} className="shrink-0">
						{navigation}
					</div>
					<div
						ref={viewport}
						data-top-bar-scroll={compact ? undefined : ""}
						className={compact ? "shrink-0" : scrollArea}
					>
						<div ref={content} className="group/strip flex h-[39px] w-max min-w-full items-center gap-2 px-1">
							{children}
						</div>
					</div>
				</div>
			</div>
			{arrow(false)}
		</div>
	);
}
