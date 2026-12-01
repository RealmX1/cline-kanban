import { useCallback, useState } from "react";
import { type LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";

/**
 * 「每个标签页各存一份」的偏好（项目范围与统一视图的分组 / 时间窗 / 排序 / 项目设备筛选共用）。
 *
 * - 实际值存本标签页的 sessionStorage：重载与 Chrome 丢弃后恢复都保留，多标签页互不影响。
 * - localStorage 同名键只记「最后一次选的」，给新开的标签页当默认值。若两边共用 localStorage，重载时每个
 *   标签页都会继承最后写入者的值——多标签页下「没做任何操作，视图自己变了」。
 */

export function readPerBrowserTabPersistedPreferenceOfThisBrowserTab(key: LocalStorageKey): string | null {
	try {
		return window.sessionStorage.getItem(key);
	} catch {
		return null;
	}
}

export function writePerBrowserTabPersistedPreferenceOfThisBrowserTab(key: LocalStorageKey, value: string): void {
	try {
		window.sessionStorage.setItem(key, value);
	} catch {
		// 存不了只是重载后回落到新标签页默认值。
	}
}

/**
 * 读本标签页的值；没有时依次取 `resolveFallbackWhenThisBrowserTabHasNoValue()`（迁移 / 一次性推导用）、
 * localStorage 里新标签页的默认值、`defaultValue`，并把结果落一份到本标签页：之后别的标签页改了默认值，
 * 本页重载也不跟着变。
 */
export function readInitialPerBrowserTabPersistedPreference<TValue extends string>(input: {
	key: LocalStorageKey;
	normalize: (raw: string) => TValue | null;
	defaultValue: TValue;
	resolveFallbackWhenThisBrowserTabHasNoValue?: () => TValue | null;
}): TValue {
	const valueOfThisBrowserTab = input.normalize(readPerBrowserTabPersistedPreferenceOfThisBrowserTab(input.key) ?? "");
	if (valueOfThisBrowserTab !== null) {
		return valueOfThisBrowserTab;
	}
	const initialValue =
		input.resolveFallbackWhenThisBrowserTabHasNoValue?.() ??
		input.normalize(readLocalStorageItem(input.key) ?? "") ??
		input.defaultValue;
	writePerBrowserTabPersistedPreferenceOfThisBrowserTab(input.key, initialValue);
	return initialValue;
}

export function usePerBrowserTabPersistedPreference<TValue extends string>(input: {
	key: LocalStorageKey;
	normalize: (raw: string) => TValue | null;
	defaultValue: TValue;
	resolveFallbackWhenThisBrowserTabHasNoValue?: () => TValue | null;
}): [TValue, (value: TValue) => void] {
	const [value, setValueState] = useState<TValue>(() => readInitialPerBrowserTabPersistedPreference(input));
	const { key } = input;
	const setValue = useCallback(
		(nextValue: TValue) => {
			setValueState(nextValue);
			writePerBrowserTabPersistedPreferenceOfThisBrowserTab(key, nextValue);
			writeLocalStorageItem(key, nextValue);
		},
		[key],
	);
	return [value, setValue];
}
