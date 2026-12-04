import { useEffect, useState } from "react";
import { readLocalPersistentKanbanInstanceId } from "@/runtime/peer-task-claim-query";

// 本机的持久实例 ID；读到之前（或读不到）为 null。
export function useLocalPersistentKanbanInstanceId(): string | null {
	const [instanceId, setInstanceId] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		void readLocalPersistentKanbanInstanceId().then((id) => {
			if (!cancelled) setInstanceId(id);
		});
		return () => {
			cancelled = true;
		};
	}, []);
	return instanceId;
}
