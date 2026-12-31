import type { NotificationSpeechAnnouncementScript } from "@runtime-contract";
import {
	type NotificationIntelligenceSettings,
	notificationIntelligenceClient,
} from "@/runtime/notification-intelligence-query";
import { canPlayNotification, notificationOwner, speak, withPlayback } from "@/voice/speech";

// EXPERIMENT_NODE: 浏览器系统语音在先导与正文之间的停顿时长（第三方 TTS 由服务端插入 1200ms 静音，另有首尾留白）
export const BROWSER_NOTIFICATION_SPEECH_LEAD_IN_TO_BODY_PAUSE_MILLISECONDS = 1500;

let notificationSpeechPlaybackChain: Promise<void> = Promise.resolve();
export function playNotificationSummarySpeech(input: {
	settings: NotificationIntelligenceSettings;
	text: string;
	// 有脚本时浏览器系统语音按「先导 → 停顿 → 正文」两段念；旧服务端不下发时退回整段念 text。
	announcementScript?: NotificationSpeechAnnouncementScript;
	candidateId?: string;
	clientId?: string;
	triggeredAt?: number;
	preview?: boolean;
}): Promise<void> {
	const play = async () => {
		if (!canPlayNotification()) {
			if (input.preview) throw new Error("正在录音或朗读，请结束后再试听");
			return;
		}
		return withPlayback(notificationOwner, async (signal) => {
			const observe = (
				observation:
					| "speech_started"
					| "speech_ended"
					| "speech_failed"
					| "speech_stale_skipped"
					| "browser_speech_has_no_audio_export",
			) => {
				if (input.candidateId && input.clientId)
					void notificationIntelligenceClient()
						.recordClientObservation.mutate({
							candidateId: input.candidateId,
							clientId: input.clientId,
							observation,
						})
						.catch(() => undefined);
			};
			if (!input.preview && input.triggeredAt && Date.now() - input.triggeredAt > 60_000) {
				observe("speech_stale_skipped");
				return;
			}
			try {
				if (input.settings.speechProvider === "browser") {
					observe("browser_speech_has_no_audio_export");
					let observed = false;
					const speakBrowserUtterance = (text: string) =>
						speak(text, signal, input.settings, () => {
							if (!observed) observe("speech_started");
							observed = true;
						});
					if (input.announcementScript) {
						await speakBrowserUtterance(input.announcementScript.leadInText);
						if (signal.aborted) return;
						await new Promise<void>((resolve) => {
							const timer = window.setTimeout(
								resolve,
								BROWSER_NOTIFICATION_SPEECH_LEAD_IN_TO_BODY_PAUSE_MILLISECONDS,
							);
							signal.addEventListener(
								"abort",
								() => {
									window.clearTimeout(timer);
									resolve();
								},
								{ once: true },
							);
						});
						await speakBrowserUtterance(input.announcementScript.bodyText);
					} else {
						await speakBrowserUtterance(input.text);
					}
				} else {
					const audio = input.preview
						? await notificationIntelligenceClient().previewSpeech.mutate()
						: await notificationIntelligenceClient().synthesizeSpeech.mutate({
								candidateId: input.candidateId ?? "",
								clientId: input.clientId ?? "",
							});
					if (!input.preview && input.triggeredAt && Date.now() - input.triggeredAt > 60_000) {
						observe("speech_stale_skipped");
						return;
					}
					if (signal.aborted) return;
					const player = new Audio(`data:${audio.mimeType};base64,${audio.audioBase64}`);
					player.volume = input.settings.speechVolume;
					await new Promise<void>((resolve, reject) => {
						const timeout = setTimeout(() => {
							player.pause();
							reject(new Error("音频播放超时"));
						}, 120_000);
						signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timeout);
								player.pause();
								resolve();
							},
							{ once: true },
						);
						player.onplaying = () => observe("speech_started");
						player.onended = () => {
							clearTimeout(timeout);
							resolve();
						};
						player.onerror = () => {
							clearTimeout(timeout);
							reject(new Error("音频播放失败"));
						};
						void player.play().catch((error) => {
							clearTimeout(timeout);
							reject(error);
						});
					});
				}
				if (!signal.aborted) observe("speech_ended");
			} catch (error) {
				if (signal.aborted) return;
				observe("speech_failed");
				throw error;
			}
		});
	};
	const next = notificationSpeechPlaybackChain.then(play, play);
	notificationSpeechPlaybackChain = next.catch(() => undefined);
	return next;
}
