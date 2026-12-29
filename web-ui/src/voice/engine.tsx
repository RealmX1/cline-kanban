import { useEffect, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

type Engine = "openai" | "openvoice";
const key = "kanban.voice.engine";
const changed = "kanban-voice-engine-change";
let temporary: Engine | undefined;
function read(): Engine {
	if (temporary) return temporary;
	try {
		return localStorage.getItem(key) === "openvoice" ? "openvoice" : "openai";
	} catch {
		return "openai";
	}
}
function subscribe(listener: () => void) {
	window.addEventListener(changed, listener);
	const reload = (event: StorageEvent) => {
		if (event.key === null || event.key === key) {
			temporary = undefined;
			listener();
		}
	};
	window.addEventListener("storage", reload);
	return () => {
		window.removeEventListener(changed, listener);
		window.removeEventListener("storage", reload);
	};
}

export function useVoiceEngine() {
	return useSyncExternalStore(subscribe, read);
}

export function VoiceEngine({ disabled = false, compact = false }: { disabled?: boolean; compact?: boolean }) {
	const engine = useVoiceEngine();
	const [model, setModel] = useState<string | null>();
	const [round, check] = useState(0);
	useEffect(() => {
		if (compact || engine !== "openvoice") return;
		let disposed = false;
		setModel(undefined);
		void getRuntimeTrpcClient(null)
			.voice.localModel.query()
			.catch(() => null)
			.then((value) => {
				if (!disposed) setModel(value);
			});
		return () => {
			disposed = true;
		};
	}, [engine, round, compact]);
	return (
		<div className="space-y-1 text-xs">
			<label className="flex flex-wrap items-center gap-2">
				<span className={compact ? "sr-only" : undefined}>任务听写</span>
				<select
					className="rounded border border-border-bright bg-surface-2 px-2 py-1 text-text-primary"
					disabled={disabled}
					value={engine}
					onChange={(e) => {
						const value = e.target.value === "openvoice" ? "openvoice" : "openai";
						try {
							localStorage.setItem(key, value);
							temporary = undefined;
						} catch {
							temporary = value;
						}
						window.dispatchEvent(new Event(changed));
					}}
				>
					<option value="openvoice">{compact ? "本机" : "看板主机 · OpenVoice"}</option>
					<option value="openai">{compact ? "云端 OpenAI" : "云端 · OpenAI"}</option>
				</select>
			</label>
			{!compact && temporary && <p>当前浏览器无法保存偏好，只在本页生效。</p>}
			{compact ? null : engine === "openvoice" ? (
				<div className="flex items-center gap-1 text-text-secondary">
					<span>
						{model === undefined
							? "正在检查本机模型…"
							: (model ?? "请检查本机 OpenVoice（端口 8100，须提供一个模型），不会切到云端")}
					</span>
					<Button size="xs" onClick={() => check((r) => r + 1)}>
						检测
					</Button>
				</div>
			) : (
				<p className="text-text-secondary">录音、筛选后的任务关键词和确认过的术语会发送至 OpenAI。</p>
			)}
		</div>
	);
}
