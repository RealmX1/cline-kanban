import { describe, expect, it } from "vitest";

import {
	parseSameRepositoryMergedBoardCardOrdering,
	parseSameRepositoryMergedBoardHiddenDevicesByRepository,
	resolveHiddenDeviceKeysOfRepository,
	serializeSameRepositoryMergedBoardHiddenDevicesByRepository,
	toggleSameRepositoryMergedBoardDeviceVisibility,
} from "@/state/same-repository-merged-board-view-preferences";

const REPO = "repository:github.com/example/cline-kanban";
const DEVICES = ["local", "peer:m2m2m2m2m2m2"];

describe("合成看板的视图偏好", () => {
	it("排序：未知值、缺省都回到交错", () => {
		expect(parseSameRepositoryMergedBoardCardOrdering(null)).toBe("interleaved_by_recent_update");
		expect(parseSameRepositoryMergedBoardCardOrdering("whatever")).toBe("interleaved_by_recent_update");
		expect(parseSameRepositoryMergedBoardCardOrdering("segmented_by_device_local_first")).toBe(
			"segmented_by_device_local_first",
		);
	});

	it("隐藏设备：坏 JSON、类型不符都回到空；非字符串项被丢弃", () => {
		expect(parseSameRepositoryMergedBoardHiddenDevicesByRepository("{")).toEqual({});
		expect(parseSameRepositoryMergedBoardHiddenDevicesByRepository("[]")).toEqual({});
		expect(parseSameRepositoryMergedBoardHiddenDevicesByRepository(JSON.stringify({ [REPO]: ["local", 3] }))).toEqual(
			{
				[REPO]: ["local"],
			},
		);
	});

	it("切换：按仓库隔离；不能把最后一台可见设备也隐藏", () => {
		const hidden = toggleSameRepositoryMergedBoardDeviceVisibility({
			hiddenDevicesByRepository: {},
			repositoryGroupKey: REPO,
			deviceKey: "peer:m2m2m2m2m2m2",
			allDeviceKeysOfRepository: DEVICES,
		});
		expect(hidden).toEqual({ [REPO]: ["peer:m2m2m2m2m2m2"] });
		const refused = toggleSameRepositoryMergedBoardDeviceVisibility({
			hiddenDevicesByRepository: hidden,
			repositoryGroupKey: REPO,
			deviceKey: "local",
			allDeviceKeysOfRepository: DEVICES,
		});
		expect(refused).toBe(hidden);
		const shownAgain = toggleSameRepositoryMergedBoardDeviceVisibility({
			hiddenDevicesByRepository: hidden,
			repositoryGroupKey: REPO,
			deviceKey: "peer:m2m2m2m2m2m2",
			allDeviceKeysOfRepository: DEVICES,
		});
		expect(shownAgain).toEqual({});
	});

	it("解析某个仓库的隐藏设备：忽略已不存在的设备，全被隐藏时视为都可见", () => {
		expect(
			resolveHiddenDeviceKeysOfRepository({
				hiddenDevicesByRepository: { [REPO]: ["peer:gonegonegone", "peer:m2m2m2m2m2m2"] },
				repositoryGroupKey: REPO,
				allDeviceKeysOfRepository: DEVICES,
			}),
		).toEqual(new Set(["peer:m2m2m2m2m2m2"]));
		expect(
			resolveHiddenDeviceKeysOfRepository({
				hiddenDevicesByRepository: { [REPO]: ["peer:m2m2m2m2m2m2"] },
				repositoryGroupKey: REPO,
				allDeviceKeysOfRepository: ["peer:m2m2m2m2m2m2"],
			}).size,
		).toBe(0);
	});

	it("序列化最多保留 50 个仓库，丢掉最早写入的", () => {
		const many = Object.fromEntries(Array.from({ length: 55 }, (_, index) => [`repository:r${index}`, ["local"]]));
		const parsed = JSON.parse(serializeSameRepositoryMergedBoardHiddenDevicesByRepository(many)) as Record<
			string,
			string[]
		>;
		expect(Object.keys(parsed)).toHaveLength(50);
		expect(parsed["repository:r0"]).toBeUndefined();
		expect(parsed["repository:r54"]).toEqual(["local"]);
	});
});
