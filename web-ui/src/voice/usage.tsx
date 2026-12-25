import { useState } from "react";
import { Button } from "@/components/ui/button";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { voiceDevice } from "./device";
import { VoiceEngine } from "./engine";

const load = () => getRuntimeTrpcClient(null).voice.usage.query();
type Rows = Awaited<ReturnType<typeof load>>["rows"];
export function VoiceUsage() {
	const [rows, setRows] = useState<Rows>();
	const [status, setStatus] = useState("");
	async function refresh() {
		setStatus("读取中…");
		try {
			const { rows, skipped } = await load();
			setRows(rows);
			setStatus(
				skipped ? `有 ${skipped} 条用量记录无法读取，合计可能不完整。` : rows.length ? "" : "本月暂无语音记录",
			);
		} catch {
			setRows(undefined);
			setStatus("语音用量读取失败，请稍后重试。");
		}
	}
	return (
		<section className="space-y-2 text-sm">
			<VoiceEngine />
			<h3 className="font-medium">语音用量</h3>
			<p className="text-xs text-text-secondary">
				按看板服务器本月、浏览器标识统计。Safari
				与主屏幕应用可能分开。按服务商已处理的音频时长估算，含空转写，实际费用以账单为准。
			</p>
			<Button size="sm" onClick={() => void refresh()}>
				{rows ? "刷新用量" : "按设备查看"}
			</Button>
			<span role="status">{status}</span>
			{[...new Set(rows?.map((r) => r.deviceId))].map((id) => {
				const items = rows?.filter((row) => row.deviceId === id) ?? [];
				const name = items[0]?.deviceName ?? "设备";
				const sum = items.reduce(
					(a, r) => ({
						calls: a.calls + r.success + r.failure,
						seconds: a.seconds + r.seconds,
						usd: a.usd + r.estimatedUsd,
					}),
					{ calls: 0, seconds: 0, usd: 0 },
				);
				return (
					<div key={id} className="space-y-1 rounded border border-border p-2">
						<div className="flex flex-wrap items-center gap-1">
							{voiceDevice() === id ? "本机" : ""}
							<input
								key={name}
								className="min-w-0 rounded bg-surface-0 px-2 py-1"
								aria-label="设备名称"
								defaultValue={name}
								maxLength={36}
								onBlur={(e) => {
									const value = e.currentTarget.value.trim();
									if (value && value !== name)
										void getRuntimeTrpcClient(null)
											.voice.rename.mutate({ deviceId: id, name: value })
											.then(refresh)
											.catch(() => setStatus("改名失败，请检查名称后重试"));
								}}
							/>
							<span className="text-xs text-text-secondary">{id.slice(0, 8)} · 改名后移开焦点保存</span>
						</div>
						<p>
							本月共 {sum.calls} 次 · {(sum.seconds / 60).toFixed(2)} 分钟 · 估算 ${sum.usd.toFixed(6)} USD
						</p>
						{items.map((row) => (
							<p key={[row.provider, row.model, row.purpose].join(".")} className="text-xs text-text-secondary">
								{row.purpose === "task_message"
									? "任务消息"
									: row.purpose === "chief_conversation"
										? "全局 Agent 对话"
										: "驾驶舱评论"}{" "}
								· {row.provider} / {row.model} · {row.seconds.toFixed(1)} 秒 · 估算 $
								{row.estimatedUsd.toFixed(6)} USD · 成功 {row.success} / 失败 {row.failure}
							</p>
						))}
					</div>
				);
			})}
		</section>
	);
}
