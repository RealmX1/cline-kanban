import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
	type SameRepositoryMergedBoardViewPreferences,
	useSameRepositoryMergedBoardViewPreferences,
} from "@/hooks/use-same-repository-merged-board-view-preferences";
import { LocalStorageKey } from "@/storage/local-storage-store";

const REPO = "repository:github.com/example/cline-kanban";
const DEVICES = ["local", "peer:m2m2m2m2m2m2"];

describe("useSameRepositoryMergedBoardViewPreferences", () => {
	let container: HTMLDivElement;
	let root: Root;
	let latest: SameRepositoryMergedBoardViewPreferences | null = null;

	function Harness() {
		latest = useSameRepositoryMergedBoardViewPreferences();
		return null;
	}

	beforeEach(() => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		window.localStorage.clear();
		container = document.body.appendChild(document.createElement("div"));
		root = createRoot(container);
	});

	afterEach(() => {
		act(() => root.unmount());
		container.remove();
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
		latest = null;
	});

	it("写入 localStorage，重新挂载后恢复", () => {
		act(() => root.render(<Harness />));
		act(() => latest?.setCardOrdering("segmented_by_device_local_first"));
		act(() =>
			latest?.toggleDeviceVisibility({
				repositoryGroupKey: REPO,
				deviceKey: "peer:m2m2m2m2m2m2",
				allDeviceKeysOfRepository: DEVICES,
			}),
		);
		expect(window.localStorage.getItem(LocalStorageKey.SameRepositoryMergedBoardCardOrdering)).toBe(
			"segmented_by_device_local_first",
		);
		act(() => root.unmount());
		root = createRoot(container);
		act(() => root.render(<Harness />));
		expect(latest?.cardOrdering).toBe("segmented_by_device_local_first");
		expect(latest?.hiddenDevicesByRepository).toEqual({ [REPO]: ["peer:m2m2m2m2m2m2"] });
		act(() => latest?.showAllDevices(REPO));
		expect(latest?.hiddenDevicesByRepository).toEqual({});
	});

	it("存储读写抛错时不崩，状态照常更新", () => {
		vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
			throw new Error("blocked");
		});
		act(() => root.render(<Harness />));
		expect(latest?.cardOrdering).toBe("interleaved_by_recent_update");
		act(() => latest?.setCardOrdering("segmented_by_device_local_first"));
		expect(latest?.cardOrdering).toBe("segmented_by_device_local_first");
	});
});
