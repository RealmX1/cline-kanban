import { createRandomUuidV4WithInsecureContextFallback as uuid } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

let device: string | undefined;
export function voiceDevice() {
	if (device) return device;
	const key = "kanban.voice.device";
	try {
		device = localStorage.getItem(key) || uuid();
		localStorage.setItem(key, device);
	} catch {
		device ??= uuid();
	}
	return device;
}

export function deviceName() {
	const ua = navigator.userAgent;
	const os = /iPhone/u.test(ua)
		? "iPhone"
		: /iPad/u.test(ua) || (/Macintosh/u.test(ua) && navigator.maxTouchPoints > 1)
			? "iPad"
			: /Android/u.test(ua)
				? "Android"
				: /Mac/u.test(ua)
					? "Mac"
					: /Windows/u.test(ua)
						? "Windows"
						: "电脑";
	const browser =
		window.matchMedia?.("(display-mode: standalone)").matches || ("standalone" in navigator && navigator.standalone)
			? "主屏幕应用"
			: /Edg/u.test(ua)
				? "Edge"
				: /Firefox|FxiOS/u.test(ua)
					? "Firefox"
					: /Chrome|CriOS/u.test(ua)
						? "Chrome"
						: /Safari/u.test(ua)
							? "Safari"
							: "浏览器";
	return `${os} · ${browser}`;
}
