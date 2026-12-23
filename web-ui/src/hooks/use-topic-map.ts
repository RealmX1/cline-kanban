import type { CrossProjectTaskSwitcherEntryInProject as Row } from "@runtime-cross-project-recently-active-task-switcher-section-assignment";
import { buildPeerKanbanInstanceQualifiedWorkspaceId } from "@runtime-peer-kanban-instance-qualified-workspace-id";
import type { TaskTopicMembership, TopicCommand, TopicCorrection, TopicView } from "@runtime-task-topics";
import type { Viewport } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TopicLayout } from "@/components/topic-map/layout";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";
import { useInterval } from "@/utils/react-use";

export function address(row: Row) {
	return JSON.stringify([row.workspaceId, row.entry.taskId, row.entry.createdAt]);
}
export function useTopicMap(active: boolean) {
	const [snapshot, setSnapshot] = useState<TopicView>();
	const [error, setError] = useState("");
	const [open, setOpen] = useState(false);
	const [focusRequest, setFocusRequest] = useState(0);
	const [selected, setSelected] = useState<string | null>(null);
	const [inspected, setInspected] = useState<string | null>(null);
	const [collapsed, setCollapsed] = useState(new Set<string>());
	const [saving, setSaving] = useState(false);
	const viewport = useRef<Viewport>();
	const layout = useRef<TopicLayout>();
	const layoutKey = useRef<{ key: string; visible: string }>();
	const [fixed, setFixed] = useState<Record<string, { x: number; y: number }>>({});
	const latest = useRef(0);
	const reload = useCallback(async () => {
		const sequence = ++latest.current;
		try {
			const value = await getRuntimeTrpcClient(null).taskTopics.snapshot.query();
			if (sequence === latest.current) {
				const keys = new Map(
					value.members.map((m) => [m.key, JSON.stringify([m.primary ?? "unassigned", ...(m.secondary ?? [])])]),
				);
				setFixed((old) => {
					const entries = Object.entries(old).filter(
						([k]) => keys.has(k) && keys.get(k) === layout.current?.groups[k],
					);
					return entries.length === Object.keys(old).length ? old : Object.fromEntries(entries);
				});
				setSnapshot((old) =>
					old?.revision === value.revision &&
					old.busy === value.busy &&
					old.warning === value.warning &&
					old.offline === value.offline &&
					old.writable === value.writable &&
					JSON.stringify(old.available) === JSON.stringify(value.available) &&
					JSON.stringify(old.settings) === JSON.stringify(value.settings)
						? old
						: value,
				);
				setError("");
			}
		} catch {
			if (sequence === latest.current) setError("无法读取话题库");
		}
	}, []);
	useEffect(() => {
		if (active) void reload();
		else setOpen(false);
		return () => {
			latest.current++;
		};
	}, [active, reload]);
	useInterval(
		() => {
			if (!saving) void reload();
		},
		active ? (snapshot?.busy ? 1800 : 15000) : null,
	);
	const update = async (input: TopicCommand) => {
		if (saving) return false;
		setSaving(true);
		latest.current++;
		try {
			await getRuntimeTrpcClient(null).taskTopics.update.mutate(input);
			await reload();
			return true;
		} catch (err) {
			await reload();
			setError(err instanceof Error ? err.message : "无法保存话题");
			return false;
		} finally {
			setSaving(false);
		}
	};
	const index = useMemo(() => {
		const topics = new Map(snapshot?.topics.map((t) => [t.id, t]));
		const byRow = new Map<string, TaskTopicMembership>();
		for (const m of snapshot?.members ?? []) {
			const workspace =
				m.instanceId === snapshot?.localId
					? m.workspaceId
					: buildPeerKanbanInstanceQualifiedWorkspaceId({
							persistentKanbanInstanceId: m.instanceId,
							workspaceId: m.workspaceId,
						});
			byRow.set(JSON.stringify([workspace, m.taskId, m.createdAt]), m);
		}
		const member = (row: Row) => byRow.get(address(row));
		return {
			topics,
			member,
			topicForEntry: (row: Row) => {
				const topic = topics.get(member(row)?.primary ?? "");
				return topic ? { id: topic.id, title: topic.name } : undefined;
			},
		};
	}, [snapshot]);
	const show = useCallback((id?: string | null) => {
		if (id !== undefined) {
			viewport.current = undefined;
			setFocusRequest((n) => n + 1);
			setSelected(id);
			setInspected(null);
		}
		setOpen(true);
	}, []);
	const hide = useCallback(() => setOpen(false), []);
	const toggle = (id: string) =>
		setCollapsed((old) => {
			const ids = new Set(old);
			if (ids.has(id)) ids.delete(id);
			else ids.add(id);
			return ids;
		});
	const correct = (change: TopicCorrection["change"]) =>
		update({
			kind: "correct",
			correction: {
				change,
				requestId: createRandomUuidV4WithInsecureContextFallback(),
				revision: snapshot?.revision ?? 0,
			},
		});
	return {
		snapshot,
		error,
		open,
		focusRequest,
		selected,
		inspected,
		setInspected,
		collapsed,
		show,
		hide,
		toggle,
		update,
		correct,
		saving,
		viewport,
		layout,
		layoutKey,
		fixed,
		setFixed,
		...index,
	};
}
export type TopicMapModel = ReturnType<typeof useTopicMap>;
