import { useCallback, useState } from "react";
import type { SameRepositoryMergedBoardCardOrdering } from "@/state/same-repository-merged-board";
import {
	parseSameRepositoryMergedBoardCardOrdering,
	parseSameRepositoryMergedBoardHiddenDevicesByRepository,
	type SameRepositoryMergedBoardHiddenDevicesByRepository,
	serializeSameRepositoryMergedBoardHiddenDevicesByRepository,
	toggleSameRepositoryMergedBoardDeviceVisibility,
} from "@/state/same-repository-merged-board-view-preferences";
import { LocalStorageKey, readLocalStorageItem, writeLocalStorageItem } from "@/storage/local-storage-store";

export interface SameRepositoryMergedBoardViewPreferences {
	cardOrdering: SameRepositoryMergedBoardCardOrdering;
	setCardOrdering: (cardOrdering: SameRepositoryMergedBoardCardOrdering) => void;
	hiddenDevicesByRepository: SameRepositoryMergedBoardHiddenDevicesByRepository;
	toggleDeviceVisibility: (input: {
		repositoryGroupKey: string;
		deviceKey: string;
		allDeviceKeysOfRepository: readonly string[];
	}) => void;
	showAllDevices: (repositoryGroupKey: string) => void;
}

// 合成看板的排序与设备筛选偏好：由 App 唯一持有，主看板与 Focus View 共用同一份。读写经 local-storage-store
// （内部已 try/catch）：存储不可用时状态照常更新，只是不跨刷新保留。
export function useSameRepositoryMergedBoardViewPreferences(): SameRepositoryMergedBoardViewPreferences {
	const [cardOrdering, setCardOrderingState] = useState<SameRepositoryMergedBoardCardOrdering>(() =>
		parseSameRepositoryMergedBoardCardOrdering(
			readLocalStorageItem(LocalStorageKey.SameRepositoryMergedBoardCardOrdering),
		),
	);
	const [hiddenDevicesByRepository, setHiddenDevicesByRepository] =
		useState<SameRepositoryMergedBoardHiddenDevicesByRepository>(() =>
			parseSameRepositoryMergedBoardHiddenDevicesByRepository(
				readLocalStorageItem(LocalStorageKey.SameRepositoryMergedBoardHiddenDevicesByRepository),
			),
		);

	const setCardOrdering = useCallback((next: SameRepositoryMergedBoardCardOrdering) => {
		setCardOrderingState(next);
		writeLocalStorageItem(LocalStorageKey.SameRepositoryMergedBoardCardOrdering, next);
	}, []);

	const persistHiddenDevices = useCallback(
		(
			update: (
				previous: SameRepositoryMergedBoardHiddenDevicesByRepository,
			) => SameRepositoryMergedBoardHiddenDevicesByRepository,
		) => {
			setHiddenDevicesByRepository((previous) => {
				const next = update(previous);
				if (next !== previous) {
					writeLocalStorageItem(
						LocalStorageKey.SameRepositoryMergedBoardHiddenDevicesByRepository,
						serializeSameRepositoryMergedBoardHiddenDevicesByRepository(next),
					);
				}
				return next;
			});
		},
		[],
	);

	const toggleDeviceVisibility = useCallback<SameRepositoryMergedBoardViewPreferences["toggleDeviceVisibility"]>(
		(input) =>
			persistHiddenDevices((previous) =>
				toggleSameRepositoryMergedBoardDeviceVisibility({ hiddenDevicesByRepository: previous, ...input }),
			),
		[persistHiddenDevices],
	);

	const showAllDevices = useCallback(
		(repositoryGroupKey: string) =>
			persistHiddenDevices((previous) => {
				if (!previous[repositoryGroupKey]) return previous;
				const { [repositoryGroupKey]: _removed, ...others } = previous;
				return others;
			}),
		[persistHiddenDevices],
	);

	return { cardOrdering, setCardOrdering, hiddenDevicesByRepository, toggleDeviceVisibility, showAllDevices };
}
