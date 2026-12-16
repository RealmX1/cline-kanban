import { isMacPlatform } from "@/utils/platform";

/**
 * 判定一个 keydown 是否是 Windows/Linux 国际键盘上的 AltGr 字符输入事件。
 *
 * Windows/Linux 的 AltGr 在事件层等价于 Ctrl+Alt，国际布局常用 AltGr+<key> 输入字符
 * （例如德语 AltGr+7/8/9/0 输入 `{` `[` `]` `}`），因此 Ctrl+Alt 系热键必须排除真实 AltGr
 * 事件，避免吞掉字符输入。`getModifierState("AltGraph")` 是区分 AltGr 与真实 Ctrl+Alt 的标准信号。
 *
 * 必须限定在非 macOS：macOS（尤其是 Firefox / Gecko `widget/cocoa`）会把物理 Option（⌥）键
 * 同时报成 `Alt` 与 `AltGraph`。不带平台判断会把 macOS 上所有正常 `⌃⌥+字母` / `⌘⌥+数字` 热键
 * 在入口直接拦截。AltGr 仅存在于非 macOS 键盘布局，因此 macOS 恒返回 `false`。
 */
export function isAltGraphCharacterInputKeyboardEvent(
	event: KeyboardEvent,
	options?: { readonly isMac?: boolean },
): boolean {
	const isMac = options?.isMac ?? isMacPlatform;
	if (isMac) {
		return false;
	}
	return typeof event.getModifierState === "function" && event.getModifierState("AltGraph");
}
