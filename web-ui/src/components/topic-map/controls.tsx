import type { TaskTopicMembership } from "@runtime-task-topics";
import { useState } from "react";
import type { TopicMapModel } from "@/hooks/use-topic-map";
import { topicColor } from "./status";

const button =
	"rounded-md border border-border bg-surface-2 px-2 py-1.5 text-xs text-text-primary hover:border-accent disabled:opacity-40";
export function TopicSettings({ map }: { map: TopicMapModel }) {
	const snap = map.snapshot;
	const [host, setHost] = useState(
		snap?.available.some((p) => p.id === snap.settings.host) ? (snap.settings.host ?? "") : "",
	);
	const [participants, setParticipants] = useState(
		snap?.settings.participants.filter((id) => snap.available.some((p) => p.id === id)) ?? [],
	);
	if (!snap) return null;
	return (
		<div className="flex flex-col gap-3 text-xs leading-5">
			<h3 className="font-semibold text-text-primary">话题库</h3>
			<label className="flex items-center gap-2">
				主设备
				<select className={button} value={host} onChange={(e) => setHost(e.target.value)}>
					<option value="">本机</option>
					{snap.available.map((p) => (
						<option key={p.id} value={p.id}>
							{p.label}
						</option>
					))}
				</select>
			</label>
			{!host &&
				snap.available.map((p) => (
					<label key={p.id}>
						<input
							type="checkbox"
							checked={participants.includes(p.id)}
							onChange={(e) =>
								setParticipants(
									e.target.checked ? [...participants, p.id] : participants.filter((id) => id !== p.id),
								)
							}
						/>{" "}
						纳入 {p.label}
					</label>
				))}
			<p>仅列出双向授权的设备。参与端请选同一台主机，主机需勾选参与端。保存将暂停 AI。</p>
			<button
				type="button"
				disabled={map.saving}
				className={button}
				onClick={() => void map.update({ kind: "configure", settings: { host: host || null, participants } })}
			>
				保存设备设置
			</button>
			<h3 className="border-t border-border pt-2 font-semibold text-text-primary">自动归组</h3>
			<p>
				全项目与历史任务一起分析。只使用标题、最多 120
				字概况、项目名、关系类型和已有话题摘要。主机会把这些材料发送给配置的辅助 AI，可能产生费用。
			</p>
			<p>可在辅助 AI 的「任务话题」配置 OpenAI · gpt-6-luna。模型不可用时保留本地建议与人工修改。</p>
			{snap.settings.host ? (
				<p>请在主设备调整 AI 设置。</p>
			) : (
				<div className="flex gap-2">
					<button
						className={button}
						type="button"
						disabled={map.saving}
						onClick={() => void map.update({ kind: !snap.enabled ? "enable" : snap.paused ? "resume" : "pause" })}
					>
						{!snap.enabled ? "开启 AI 自动归组" : snap.paused ? "继续分析" : "暂停分析"}
					</button>
					{snap.enabled && (
						<button
							className={button}
							type="button"
							disabled={map.saving || snap.busy}
							onClick={() => void map.update({ kind: "recompute" })}
						>
							全量重算
						</button>
					)}
				</div>
			)}
		</div>
	);
}
export function MembershipEditor({ map, member }: { map: TopicMapModel; member: TaskTopicMembership }) {
	const [choice, setChoice] = useState(member.primary ?? "");
	const [others, setOthers] = useState(member.secondary);
	const [name, setName] = useState("");
	const { key } = member;
	return (
		<div className="flex flex-col gap-2 text-xs">
			<p className="text-text-secondary">
				{{ ai: "AI 归组", manual: "人工纠正", local: "本地建议" }[member.source]} · {member.reason}
			</p>
			<div className="flex flex-wrap gap-1">
				{[member.primary, ...member.secondary].map(
					(id, i) =>
						id && (
							<button key={id} type="button" style={{ color: topicColor(id) }} onClick={() => map.show(id)}>
								{i ? "关联" : "主话题"} · {map.topics.get(id)?.name}
							</button>
						),
				)}
			</div>
			<fieldset disabled={!map.snapshot?.writable || map.saving} className="flex flex-col gap-2 disabled:opacity-60">
				<select
					aria-label="主话题"
					className={button}
					value={choice}
					onChange={(e) => {
						setChoice(e.target.value);
						setOthers(others.filter((id) => id !== e.target.value));
					}}
				>
					<option value="">选择主话题</option>
					{[...map.topics.values()].map((t) => (
						<option key={t.id} value={t.id}>
							{t.name}
						</option>
					))}
					<option value="new">＋ 新建话题</option>
				</select>
				{choice === "new" ? (
					<input
						aria-label="新话题名"
						className={button}
						maxLength={48}
						placeholder="话题名"
						value={name}
						onChange={(e) => setName(e.target.value)}
					/>
				) : (
					choice && (
						<details>
							<summary className="cursor-pointer">次话题 · {others.length}/2</summary>
							<div className="flex max-h-36 flex-col overflow-auto">
								{[...map.topics.values()]
									.filter((t) => t.id !== choice)
									.map((t) => (
										<label key={t.id}>
											<input
												type="checkbox"
												disabled={!others.includes(t.id) && others.length >= 2}
												checked={others.includes(t.id)}
												onChange={(e) =>
													setOthers(
														e.target.checked ? [...others, t.id] : others.filter((i) => i !== t.id),
													)
												}
											/>{" "}
											{t.name}
										</label>
									))}
							</div>
						</details>
					)
				)}
				<div className="flex flex-wrap gap-1">
					<button
						type="button"
						disabled={!choice || (choice === "new" && !name.trim())}
						className={button}
						onClick={() =>
							void map.correct(
								choice === "new"
									? { kind: "create", key, name }
									: { kind: "move", key, topicId: choice, secondary: others },
							)
						}
					>
						保存归属
					</button>
					<button type="button" className={button} onClick={() => void map.correct({ kind: "exclude", key })}>
						排除
					</button>
					<button type="button" className={button} onClick={() => void map.correct({ kind: "restore", key })}>
						恢复自动
					</button>
				</div>
			</fieldset>
		</div>
	);
}
export function RenameTopic({ map, id }: { map: TopicMapModel; id: string }) {
	const topic = map.topics.get(id);
	const [name, setName] = useState(topic?.name ?? "");
	if (!topic) return null;
	return (
		<div className="flex flex-col gap-2">
			<p>{topic.goal}</p>
			<input
				aria-label="话题名"
				className={button}
				value={name}
				maxLength={48}
				onChange={(e) => setName(e.target.value)}
			/>
			<button
				className={button}
				type="button"
				disabled={!map.snapshot?.writable || map.saving || !name.trim() || name === topic.name}
				onClick={() => void map.correct({ kind: "rename", topicId: id, name })}
			>
				保存话题名
			</button>
		</div>
	);
}
