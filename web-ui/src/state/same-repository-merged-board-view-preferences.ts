import {
	DEFAULT_SAME_REPOSITORY_MERGED_BOARD_CARD_ORDERING,
	type SameRepositoryMergedBoardCardOrdering,
} from "@/state/same-repository-merged-board";

// 同源项目合成看板的「看的方式」：每个浏览器自己的偏好（localStorage），丢了就回到默认（交错、全部设备可见）。

const SAME_REPOSITORY_MERGED_BOARD_CARD_ORDERINGS: readonly SameRepositoryMergedBoardCardOrdering[] = [
	"interleaved_by_recent_update",
	"segmented_by_device_local_first",
];

// 按仓库记的隐藏设备最多留这么多个仓库，超出时丢掉最早写入的（对象键保持插入顺序）。
const MAX_REPOSITORIES_WITH_HIDDEN_DEVICES = 50;

export type SameRepositoryMergedBoardHiddenDevicesByRepository = Readonly<Record<string, readonly string[]>>;

export function parseSameRepositoryMergedBoardCardOrdering(raw: string | null): SameRepositoryMergedBoardCardOrdering {
	return (
		SAME_REPOSITORY_MERGED_BOARD_CARD_ORDERINGS.find((ordering) => ordering === raw) ??
		DEFAULT_SAME_REPOSITORY_MERGED_BOARD_CARD_ORDERING
	);
}

export function parseSameRepositoryMergedBoardHiddenDevicesByRepository(
	raw: string | null,
): SameRepositoryMergedBoardHiddenDevicesByRepository {
	if (!raw) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return {};
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
	const result: Record<string, string[]> = {};
	for (const [repositoryGroupKey, deviceKeys] of Object.entries(parsed)) {
		if (!Array.isArray(deviceKeys)) continue;
		const valid = deviceKeys.filter((deviceKey): deviceKey is string => typeof deviceKey === "string");
		if (valid.length > 0) result[repositoryGroupKey] = [...new Set(valid)];
	}
	return result;
}

export function serializeSameRepositoryMergedBoardHiddenDevicesByRepository(
	value: SameRepositoryMergedBoardHiddenDevicesByRepository,
): string {
	const entries = Object.entries(value).filter(([, deviceKeys]) => deviceKeys.length > 0);
	return JSON.stringify(Object.fromEntries(entries.slice(-MAX_REPOSITORIES_WITH_HIDDEN_DEVICES)));
}

/**
 * 切换某台设备在某个仓库合成看板里的可见性。不能把最后一台可见的设备也隐藏掉（那样看板一张卡也没有、也没有
 * 可以点回来的提示）；这种请求原样返回。
 */
export function toggleSameRepositoryMergedBoardDeviceVisibility(input: {
	hiddenDevicesByRepository: SameRepositoryMergedBoardHiddenDevicesByRepository;
	repositoryGroupKey: string;
	deviceKey: string;
	allDeviceKeysOfRepository: readonly string[];
}): SameRepositoryMergedBoardHiddenDevicesByRepository {
	const { hiddenDevicesByRepository, repositoryGroupKey, deviceKey, allDeviceKeysOfRepository } = input;
	const hidden = new Set(hiddenDevicesByRepository[repositoryGroupKey] ?? []);
	if (hidden.has(deviceKey)) {
		hidden.delete(deviceKey);
	} else {
		const visibleAfter = allDeviceKeysOfRepository.filter((key) => key !== deviceKey && !hidden.has(key));
		if (visibleAfter.length === 0) return hiddenDevicesByRepository;
		hidden.add(deviceKey);
	}
	const { [repositoryGroupKey]: _previous, ...others } = hiddenDevicesByRepository;
	// 重新写入时挪到最后：上限截断丢的是最久没动过的仓库。
	return hidden.size > 0 ? { ...others, [repositoryGroupKey]: [...hidden] } : others;
}

// 某个仓库此刻要隐藏的设备：只取这个仓库现有设备里的（已不存在的设备键不起作用），并保证至少一台可见。
export function resolveHiddenDeviceKeysOfRepository(input: {
	hiddenDevicesByRepository: SameRepositoryMergedBoardHiddenDevicesByRepository;
	repositoryGroupKey: string;
	allDeviceKeysOfRepository: readonly string[];
}): ReadonlySet<string> {
	const stored = new Set(input.hiddenDevicesByRepository[input.repositoryGroupKey] ?? []);
	const hidden = input.allDeviceKeysOfRepository.filter((deviceKey) => stored.has(deviceKey));
	return hidden.length >= input.allDeviceKeysOfRepository.length ? new Set() : new Set(hidden);
}
