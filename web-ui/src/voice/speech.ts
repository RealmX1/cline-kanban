import { convertTechnicalTextToNotificationSpokenForm } from "@runtime-spoken-form";
import { microphoneBusy } from "./record";

export function conclusion(content: string) {
	const parts = content.split(/^#{1,4}[ \t]*(?:TL;?DR|结论|总结)[ \t]*$/imu);
	const summary = parts.length > 1 ? (parts.at(-1) ?? content) : content;
	const text = summary
		.slice(0, 8000)
		.replace(/<!--[\s\S]*?-->/gu, " ")
		.replace(/(?:卡号|决定号|编号)\s*[：:]?\s*(?:D-[a-z0-9]{4}(?:@\d+)?|[a-z0-9]{5})(?![a-z0-9])/giu, " ")
		.replace(
			/(?<![a-z0-9])(?:D-[a-z0-9]{4}(?:@\d+)?|Q\d+|(?=[a-f\d]{0,4}\d)(?=[a-f\d]{0,4}[a-f])[a-f\d]{5})(?![a-z0-9])/giu,
			" ",
		);
	return convertTechnicalTextToNotificationSpokenForm(text, /\p{Script=Han}/u.test(text) ? "zh-CN" : "en-US", {
		maximumSpokenCharacters: 180,
	});
}

type Options = { summaryLanguage: string; speechSpeed: number; speechPitch: number; speechVolume: number };
type Playback = { owner: symbol; controller: AbortController };
let current: Playback | undefined;
export const notificationOwner = Symbol("notification");
export function cancelSpeech(owner?: symbol) {
	if (current && (!owner || current.owner === owner)) current.controller.abort();
}
export function canPlayNotification() {
	return !microphoneBusy() && (!current || current.owner === notificationOwner);
}

// 一个通知的先导、停顿、正文共用一次所有权。录音和手动播放可打断通知，反向不抢占。
export async function withPlayback(owner: symbol, play: (signal: AbortSignal) => Promise<void>) {
	if (microphoneBusy()) throw new Error("请先结束录音");
	if (owner === notificationOwner && !canPlayNotification()) return;
	cancelSpeech();
	const slot = { owner, controller: new AbortController() };
	current = slot;
	try {
		await play(slot.controller.signal);
	} finally {
		if (current === slot) current = undefined;
	}
}

export async function speak(text: string, signal: AbortSignal, settings?: Options, started?: () => void) {
	if (signal.aborted) return;
	if (!text.trim()) throw new Error("这段回答没有可朗读的文字");
	if (!window.speechSynthesis) throw new Error("当前浏览器不支持系统语音");
	const voices = window.speechSynthesis.getVoices();
	let savedUri: string | null = null;
	try {
		savedUri = localStorage.getItem("kanban-notification-browser-voice-uri");
	} catch {
		/* 隐私窗口没有存储 */
	}
	const language = settings?.summaryLanguage ?? (/\p{Script=Han}/u.test(text) ? "zh-CN" : "en-US");
	const matching = voices.filter((v) => v.lang.toLowerCase().startsWith(language.slice(0, 2)));
	if (settings && voices.length && !matching.length)
		throw new Error("当前设备没有所选语言的语音，请安装语音或选择第三方服务");
	const utterance = new SpeechSynthesisUtterance(text.slice(0, 500));
	utterance.lang = language;
	utterance.rate = settings?.speechSpeed ?? 1;
	utterance.pitch = settings?.speechPitch ?? 1;
	utterance.volume = settings?.speechVolume ?? 1;
	utterance.voice =
		matching.find((v) => v.voiceURI === savedUri) ?? matching.find((v) => v.localService) ?? matching[0] ?? null;
	return new Promise<void>((resolve, reject) => {
		let done = false;
		let timeout = window.setTimeout(() => fail("语音没有开始，请点击重试"), 5000);
		function finish(error?: string) {
			if (done) return;
			done = true;
			signal.removeEventListener("abort", stop);
			window.clearTimeout(timeout);
			if (error) reject(new Error(error));
			else resolve();
		}
		function stop() {
			finish();
			window.speechSynthesis.cancel();
		}
		function fail(reason: string) {
			finish(reason);
			window.speechSynthesis.cancel();
		}
		signal.addEventListener("abort", stop, { once: true });
		utterance.onstart = () => {
			if (done || signal.aborted) return;
			window.clearTimeout(timeout);
			timeout = window.setTimeout(() => fail("浏览器语音播放超时"), 120000);
			started?.();
		};
		utterance.onend = () => finish();
		utterance.onerror = () => finish("浏览器阻止了语音播放，请点击重试");
		try {
			window.speechSynthesis.speak(utterance);
		} catch {
			finish("系统语音暂不可用");
		}
	});
}
