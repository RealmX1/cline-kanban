export const maximumSeconds = 600;
const rate = 16000;
let capturing = false;
export function microphoneBusy() {
	return capturing;
}

export function encodeWav(samples: Int16Array) {
	const data = new ArrayBuffer(44 + samples.byteLength);
	const view = new DataView(data);
	const label = (offset: number, text: string) =>
		new Uint8Array(data, offset, text.length).set(new TextEncoder().encode(text));
	label(0, "RIFF");
	view.setUint32(4, data.byteLength - 8, true);
	label(8, "WAVEfmt ");
	view.setUint32(16, 16, true);
	view.setUint16(20, 1, true);
	view.setUint16(22, 1, true);
	view.setUint32(24, rate, true);
	view.setUint32(28, rate * 2, true);
	view.setUint16(32, 2, true);
	view.setUint16(34, 16, true);
	label(36, "data");
	view.setUint32(40, samples.byteLength, true);
	for (let i = 0; i < samples.length; i++) view.setInt16(44 + i * 2, samples[i] ?? 0, true);
	return new Blob([data], { type: "audio/wav" });
}

// WebKit 在锁屏、来电时可能只静音轨道。停止时同步取走已采样的部分，先关麦再编码。
export function startRecording(onReady: () => void, onStop: (audio: Blob | null, error?: string) => void) {
	if (capturing) throw new Error("已有录音正在进行");
	if (!navigator.mediaDevices?.getUserMedia || !window.AudioContext)
		throw new Error("当前页面无法使用麦克风，请用 HTTPS 打开");
	const context = new AudioContext();
	capturing = true;
	const pcm = new Int16Array(rate * maximumSeconds);
	let written = 0,
		total = 0,
		sum = 0,
		count = 0;
	let stream: MediaStream | undefined;
	let node: ScriptProcessorNode | undefined;
	let stopped = false;
	let timer: number | undefined;
	function interrupt() {
		stop();
	}
	function visibility() {
		if (document.hidden) stop();
	}
	function stop(error?: string) {
		if (stopped) return;
		stopped = true;
		window.clearTimeout(timer);
		document.removeEventListener("visibilitychange", visibility);
		window.removeEventListener("pagehide", interrupt);
		stream?.getTracks().forEach((track) => {
			track.stop();
		});
		if (node) {
			node.onaudioprocess = null;
			node.disconnect();
		}
		void context.close().catch(() => {});
		capturing = false;
		onStop(written ? encodeWav(pcm.subarray(0, written)) : null, error);
	}
	document.addEventListener("visibilitychange", visibility);
	window.addEventListener("pagehide", interrupt);
	void context.resume().catch(() => stop("无法启动录音，请再点一次"));
	navigator.mediaDevices
		.getUserMedia({ audio: { channelCount: 1 }, video: false })
		.then(async (media) => {
			if (stopped) {
				media.getTracks().forEach((track) => {
					track.stop();
				});
				return;
			}
			stream = media;
			const track = media.getAudioTracks()[0];
			if (!track) return stop("没有可用的麦克风");
			track.addEventListener("mute", interrupt);
			track.addEventListener("ended", interrupt);
			timer = window.setTimeout(() => stop("麦克风未能开始采样，请再点一次"), 5000);
			if (context.state !== "running")
				try {
					await context.resume();
				} catch {
					return stop("录音未能唤醒，请再点一次");
				}
			if (stopped) return;
			if (context.state !== "running" || track.readyState === "ended") return stop("麦克风未能启动，请再点一次");
			context.onstatechange = () => {
				if (["interrupted", "suspended"].includes(context.state)) stop();
			};
			// 在设备原生采样率下采集，带着跨块余数对每个输出帧的输入样本取平均。
			node = context.createScriptProcessor(2048, 1, 1);
			node.onaudioprocess = (e) => {
				if (stopped) return;
				if (!total) {
					window.clearTimeout(timer);
					timer = window.setTimeout(interrupt, maximumSeconds * 1000);
					onReady();
				}
				for (const sample of e.inputBuffer.getChannelData(0)) {
					sum += sample;
					count++;
					total++;
					if (total * rate < (written + 1) * context.sampleRate) continue;
					pcm[written++] = Math.max(-32768, Math.min(32767, Math.round((sum / count) * 32768)));
					sum = 0;
					count = 0;
					if (written === pcm.length) return stop();
				}
			};
			context.createMediaStreamSource(media).connect(node);
			node.connect(context.destination);
		})
		.catch((error: unknown) =>
			stop(
				error instanceof DOMException && error.name === "NotAllowedError"
					? "麦克风权限被拒绝，请在浏览器设置中允许访问"
					: "未能打开麦克风，请检查设备和权限",
			),
		);
	return () => stop(written ? undefined : "");
}
