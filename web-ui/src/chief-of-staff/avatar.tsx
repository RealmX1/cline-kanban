import * as Menu from "@radix-ui/react-dropdown-menu";
import { Check, ChevronDown } from "lucide-react";
import { useRawLocalStorageValue } from "@/utils/react-use";

const designs = {
	pilot: "巡航员",
	owl: "夜航鸮",
	orbit: "星环",
};
type Avatar = keyof typeof designs;
const normalize = (value: string) => (Object.hasOwn(designs, value) ? (value as Avatar) : null);

export function useAgentAvatar() {
	return useRawLocalStorageValue<Avatar>("chief.window.avatar", "pilot", normalize);
}

export function AgentAvatar({ design }: { design: Avatar }) {
	return (
		<svg aria-hidden="true" data-avatar={design} viewBox="0 0 48 48" fill="none">
			{design === "owl" ? (
				<>
					<path fill="#fb923c" d="M5 5l12 6q7-2 14 0L43 5v20a19 19 0 0 1-38 0Z" />
					<path fill="#ffedd5" d="M24 17a10 10 0 1 1 7 17l-7 6-7-6a10 10 0 1 1 7-17Z" />
					<g fill="#172639">
						<circle cx="16" cy="23" r="6" />
						<circle cx="32" cy="23" r="6" />
					</g>
					<g fill="#fff">
						<circle cx="18" cy="21" r="2" />
						<circle cx="34" cy="21" r="2" />
					</g>
					<path d="M20 29h8l-4 6Z" fill="#d97706" />
				</>
			) : design === "orbit" ? (
				<>
					<circle cx="24" cy="24" r="16" fill="#c4b5fd" />
					<path d="M11 15a16 16 0 0 1 26 18c-5 4-18-1-26-18" fill="#a78bfa" />
					<ellipse
						cx="24"
						cy="24"
						rx="23"
						ry="6.5"
						transform="rotate(-27 24 24)"
						stroke="#f5d0fe"
						strokeWidth="2.5"
					/>
					<circle cx="35" cy="6" r="3" fill="#fef3c7" />
					<circle cx="16" cy="18" r="4" fill="#ede9fe" />
				</>
			) : (
				<>
					<path d="M24 13V7" stroke="#7dd3fc" strokeWidth="3" />
					<circle cx="24" cy="6" r="3" fill="#fbbf24" />
					<rect x="2" y="21" width="44" height="13" rx="5" fill="#38bdf8" />
					<rect x="6" y="11" width="36" height="30" rx="12" fill="#bae6fd" />
					<rect x="10" y="17" width="28" height="18" rx="8" fill="#10283c" />
					<path d="M17 24v4m14-4v4" stroke="#e0f2fe" strokeWidth="4" strokeLinecap="round" />
					<path d="M21.5 29q2.5 3 5 0" fill="none" stroke="#38bdf8" strokeWidth="1.8" strokeLinecap="round" />
				</>
			)}
		</svg>
	);
}

export function AvatarMenu({
	design,
	select,
	resetPosition,
}: {
	design: Avatar;
	select: (next: Avatar) => void;
	resetPosition: () => void;
}) {
	return (
		<Menu.Root modal={false}>
			<Menu.Trigger
				aria-label="更换全局 Agent 形象"
				title="更换形象"
				className="flex h-9 items-center gap-1 rounded-md px-1 text-text-secondary hover:bg-surface-3 focus-visible:outline-accent max-[1099px]:order-last max-[1099px]:ml-auto max-[1099px]:min-h-11"
			>
				<span className="size-6">
					<AgentAvatar design={design} />
				</span>
				<ChevronDown size={14} />
			</Menu.Trigger>
			<Menu.Content
				align="start"
				sideOffset={2}
				collisionPadding={6}
				className="z-50 w-44 rounded-lg border border-border-bright bg-surface-1 p-1 text-sm text-text-primary shadow-xl"
			>
				<Menu.Label className="px-2 py-1 text-xs text-text-secondary">全局 Agent 形象</Menu.Label>
				<Menu.RadioGroup
					value={design}
					onValueChange={(value) => {
						const choice = normalize(value);
						if (choice) select(choice);
					}}
				>
					{(Object.keys(designs) as Avatar[]).map((key) => (
						<Menu.RadioItem
							key={key}
							value={key}
							className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md px-2 outline-none data-highlighted:bg-surface-3"
						>
							<span className="size-8">
								<AgentAvatar design={key} />
							</span>
							{designs[key]}
							<Menu.ItemIndicator className="ml-auto text-status-blue">
								<Check size={16} />
							</Menu.ItemIndicator>
						</Menu.RadioItem>
					))}
				</Menu.RadioGroup>
				<Menu.Separator className="my-1 border-t border-border" />
				<Menu.Item
					onSelect={resetPosition}
					className="flex min-h-11 cursor-pointer items-center rounded-md px-2 outline-none data-highlighted:bg-surface-3"
				>
					恢复形象默认位置
				</Menu.Item>
			</Menu.Content>
		</Menu.Root>
	);
}
