import { useHotkeys } from "react-hotkeys-hook";
import { showAppToast } from "@/components/app-toaster";
import {
	buildProjectNumericSlotGroupBindHotkeyBinding,
	buildProjectNumericSlotGroupJumpHotkeyBinding,
	formatProjectNumericSlotGroupBindHotkeyLabel,
	formatProjectNumericSlotGroupJumpHotkeyLabel,
	isProjectNumericSlotGroupJumpHotkeyPreemptedByOperatingSystem,
} from "@/components/top-bar-project-switcher/project-numeric-slot-group-hotkey-descriptors";
import { usePageActive } from "@/hooks/use-page-activity";
import {
	PROJECT_NUMERIC_SLOT_GROUP_NUMBERS,
	type ProjectNumericSlotGroupAssignments,
	type ProjectNumericSlotGroupNumber,
} from "@/hooks/use-project-numeric-slot-group-assignments";
import type { RuntimeProjectSummary } from "@/runtime/types";
import { isAltGraphCharacterInputKeyboardEvent } from "@/utils/keyboard-event-alt-graph-detection";

/**
 * 每个 useHotkeys 都注册整组键串（库支持 `readonly string[]`），再用回调里的 `hotkeysEvent.hotkey`
 * ——它就是注册时传进去的原始串——反查槽位号。这样只要两次 useHotkeys 调用，而不是在循环里调 18 次
 * （那会违反 rules-of-hooks）。
 */
const PROJECT_NUMERIC_SLOT_GROUP_JUMP_HOTKEY_BINDINGS: readonly string[] = PROJECT_NUMERIC_SLOT_GROUP_NUMBERS.map(
	buildProjectNumericSlotGroupJumpHotkeyBinding,
);
const PROJECT_NUMERIC_SLOT_GROUP_BIND_HOTKEY_BINDINGS: readonly string[] = PROJECT_NUMERIC_SLOT_GROUP_NUMBERS.map(
	buildProjectNumericSlotGroupBindHotkeyBinding,
);

const SLOT_NUMBER_BY_JUMP_HOTKEY_BINDING = new Map<string, ProjectNumericSlotGroupNumber>(
	PROJECT_NUMERIC_SLOT_GROUP_NUMBERS.map((slotNumber) => [
		buildProjectNumericSlotGroupJumpHotkeyBinding(slotNumber),
		slotNumber,
	]),
);
const SLOT_NUMBER_BY_BIND_HOTKEY_BINDING = new Map<string, ProjectNumericSlotGroupNumber>(
	PROJECT_NUMERIC_SLOT_GROUP_NUMBERS.map((slotNumber) => [
		buildProjectNumericSlotGroupBindHotkeyBinding(slotNumber),
		slotNumber,
	]),
);

// 模块级稳定单参包装：既防止 react-hotkeys-hook 因内联函数引用变化在每次重渲染时解绑重绑监听，
// 也避免宿主回调传入额外实参时干扰共享检测函数的可选参数。
function ignoreAltGraphCharacterInputEvent(keyboardEvent: KeyboardEvent): boolean {
	return isAltGraphCharacterInputKeyboardEvent(keyboardEvent);
}

interface UseProjectNumericSlotGroupHotkeysInput {
	projects: readonly RuntimeProjectSummary[];
	currentProjectId: string | null;
	// Board Scope 下跳到当前项目不是 no-op：onSelectProject 会把范围收窄到它（与切换器里选当前项目一致）。
	isBoardScopeAllProjectsSelected: boolean;
	numericSlotGroupAssignments: ProjectNumericSlotGroupAssignments;
	onSelectProject: (projectId: string) => void;
	onAssignProjectToNumericSlotGroupNumber: (slotNumber: ProjectNumericSlotGroupNumber, projectId: string) => void;
}

/**
 * 《红警》式项目编组热键：`mod+shift+1..9` 跳转，`mod+alt+1..9` 把当前项目绑到该槽位。
 *
 * 与 use-app-hotkeys 并列而非塞进它：后者已有 8 个 useHotkeys 调用，再加一组编组键会把那个文件的
 * 主题冲淡成「什么键都在这」。
 *
 * 键匹配走 `event.code`（react-hotkeys-hook 默认 `useKey: false`，内部把 `Digit1` 归一成 `1`），
 * 所以 macOS 上 ⌥ 对字符的替换（⌥1 = ¡）不影响识别，无需额外兜底。
 */
export function useProjectNumericSlotGroupHotkeys({
	projects,
	currentProjectId,
	isBoardScopeAllProjectsSelected,
	numericSlotGroupAssignments,
	onSelectProject,
	onAssignProjectToNumericSlotGroupNumber,
}: UseProjectNumericSlotGroupHotkeysInput): void {
	const active = usePageActive();
	useHotkeys(
		PROJECT_NUMERIC_SLOT_GROUP_JUMP_HOTKEY_BINDINGS,
		(_keyboardEvent, hotkeysEvent) => {
			const slotNumber = SLOT_NUMBER_BY_JUMP_HOTKEY_BINDING.get(hotkeysEvent.hotkey);
			if (slotNumber === undefined) {
				return;
			}
			const projectId = numericSlotGroupAssignments[String(slotNumber)];
			// 空槽位静默 no-op：按到没绑过的数字不该弹提示打断手感。
			if (!projectId) {
				return;
			}
			if (projectId === currentProjectId && !isBoardScopeAllProjectsSelected) {
				return;
			}
			onSelectProject(projectId);
		},
		{
			enabled: active,
			enableOnFormTags: true,
			enableOnContentEditable: true,
			preventDefault: true,
		},
		[currentProjectId, isBoardScopeAllProjectsSelected, numericSlotGroupAssignments, onSelectProject],
	);

	useHotkeys(
		PROJECT_NUMERIC_SLOT_GROUP_BIND_HOTKEY_BINDINGS,
		(_keyboardEvent, hotkeysEvent) => {
			const slotNumber = SLOT_NUMBER_BY_BIND_HOTKEY_BINDING.get(hotkeysEvent.hotkey);
			if (slotNumber === undefined || !currentProjectId) {
				return;
			}
			const project = projects.find((candidate) => candidate.id === currentProjectId);
			if (!project) {
				return;
			}
			onAssignProjectToNumericSlotGroupNumber(slotNumber, currentProjectId);

			const jumpHotkeyLabel = formatProjectNumericSlotGroupJumpHotkeyLabel(slotNumber);
			const bindHotkeyLabel = formatProjectNumericSlotGroupBindHotkeyLabel(slotNumber);
			const isJumpHotkeyPreempted = isProjectNumericSlotGroupJumpHotkeyPreemptedByOperatingSystem(slotNumber);
			showAppToast(
				{
					intent: "success",
					message: isJumpHotkeyPreempted
						? `${project.name} is now slot ${slotNumber}. ${jumpHotkeyLabel} is reserved by macOS for screenshots, so use the project switcher to jump there.`
						: `${project.name} is now slot ${slotNumber}. Jump back with ${jumpHotkeyLabel}.`,
				},
				// 同一槽位连按只更新同一条 toast，不堆一叠。
				`project-numeric-slot-group-binding:${bindHotkeyLabel}`,
			);
		},
		{
			enabled: active,
			enableOnFormTags: true,
			enableOnContentEditable: true,
			preventDefault: true,
			// ignoreEventWhen 在 react-hotkeys-hook 内部先于 preventDefault 与回调执行，所以 AltGr
			// 敲出的字符既不会被吞掉、也不会误绑槽位。放在回调里判断已经太晚（preventDefault 先跑了）。
			ignoreEventWhen: ignoreAltGraphCharacterInputEvent,
		},
		[currentProjectId, onAssignProjectToNumericSlotGroupNumber, projects],
	);
}
