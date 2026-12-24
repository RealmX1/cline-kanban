import { Square, Volume2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import type { RuntimeTaskChatMessage } from "@/runtime/types";
import { cancelSpeech, conclusion, speak, withPlayback } from "./speech";

const setting = "kanban.voice.automatic";
const listeners = new Set<() => void>();
let autoRead = false;
try {
	autoRead = localStorage.getItem(setting) === "true";
} catch {
	/* 仅本页 */
}
function subscribe(listener: () => void) {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
function changeAuto(value: boolean) {
	autoRead = value;
	try {
		localStorage.setItem(setting, String(value));
	} catch {
		/* 仅本页 */
	}
	for (const listener of listeners) listener();
}
export function isAnswer(message: RuntimeTaskChatMessage) {
	return (
		message.role === "assistant" &&
		!!message.content.trim() &&
		!message.meta?.deferredBody &&
		(!message.meta?.assistantTier || message.meta.assistantTier === "turn_final_response")
	);
}

export function useAnswerPlayback(
	taskId: string | null | undefined,
	messages: readonly RuntimeTaskChatMessage[],
	hidden: boolean,
	streaming = false,
	manualOnly = false,
	searching = false,
) {
	const auto = useSyncExternalStore(subscribe, () => autoRead);
	const [owner] = useState(() => Symbol("answer"));
	const [playing, setPlaying] = useState<string>();
	const [feedback, setFeedback] = useState<{ id: string; message: string }>();
	const active = useRef(0);

	let latest: RuntimeTaskChatMessage | undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m && isAnswer(m)) {
			latest = m;
			break;
		}
	}
	const observed = useRef(new Set<string>());
	const initialized = useRef(false);
	const currentTask = useRef(taskId);
	const play = useCallback(
		(answer: RuntimeTaskChatMessage) => {
			const playbackSequence = ++active.current;
			setFeedback(undefined);
			setPlaying(answer.id);
			void withPlayback(owner, (signal) => speak(conclusion(answer.content), signal))
				.catch((error: unknown) => {
					if (active.current === playbackSequence && error instanceof Error && error.message !== "已停止朗读")
						setFeedback({ id: answer.id, message: error.message });
				})
				.finally(() => {
					if (active.current === playbackSequence) setPlaying(undefined);
				});
		},
		[owner],
	);
	useEffect(() => {
		if (currentTask.current !== taskId || hidden) {
			currentTask.current = taskId;
			observed.current.clear();
			initialized.current = false;
		}
		setPlaying(undefined);
		setFeedback(undefined);
		return () => {
			active.current++;
			cancelSpeech(owner);
		};
	}, [owner, taskId, hidden]);
	useEffect(() => {
		if (hidden || manualOnly || !messages.length) return;
		// 首屏和切换回来的历史只作为基线，不比较手机和服务端时钟。
		const remember = () => {
			for (const message of messages) if (isAnswer(message)) observed.current.add(message.id);
		};
		if (!initialized.current) {
			initialized.current = true;
			remember();

			return;
		}
		if (!latest || observed.current.has(latest.id)) return;
		if (streaming) return;
		remember();
		if (auto && !searching && !document.hidden) play(latest);
	}, [auto, hidden, manualOnly, messages, streaming, latest, play, searching]);
	return (answer: RuntimeTaskChatMessage) => {
		if (!isAnswer(answer)) return null;
		const live = playing === answer.id;
		return (
			<div className="flex flex-wrap items-center gap-2 text-xs text-text-secondary">
				<Button
					size="sm"
					variant="ghost"
					icon={live ? <Square size={14} /> : <Volume2 size={14} />}
					aria-label={live ? "停止朗读" : "念给我听"}
					title={live ? "停止朗读" : "念给我听"}
					onClick={() => (live ? cancelSpeech(owner) : play(answer))}
				>
					{answer.id === latest?.id || live ? (live ? "停止朗读" : "念给我听") : null}
				</Button>
				{!manualOnly && answer.id === latest?.id && (
					<label className="flex items-center gap-1">
						<input type="checkbox" checked={auto} onChange={(e) => changeAuto(e.target.checked)} />
						自动念新回答
					</label>
				)}
				{feedback?.id === answer.id && <span role="status">{feedback.message}</span>}
			</div>
		);
	};
}
