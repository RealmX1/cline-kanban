import {
	type NativeTranscriptReadHandle,
	scanNativeTranscriptPrefix,
} from "../agent-session-history/codex-transcript-read-source";
import { HotForkRejection, ParentNotReadyError } from "./rejection";

// 单条 JSONL 的原始字节数，不含 LF。与转录总长、单轮请求数和模型窗口无关。
export const maximumRecordBytes = 8 * 1024 * 1024;
export function checkRecordBytes(bytes: number) {
	if (bytes > maximumRecordBytes) throw new HotForkRejection("history_record_too_large");
}

// 读取器复用块内存。跨块只保留尚未结束的行，换行后一次解码完整 UTF-8。
export async function scanTranscriptLines(
	file: NativeTranscriptReadHandle,
	size: number,
	signal: AbortSignal | undefined,
	consume: (text: string, lineStart: number) => void,
	options?: { onChunk?: (chunk: Uint8Array) => void; startByteOffset?: number },
) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const tail: Buffer[] = [];
	let lineStart = options?.startByteOffset ?? 0,
		offset = lineStart;
	await scanNativeTranscriptPrefix(
		file,
		size,
		(chunk) => {
			signal?.throwIfAborted();
			options?.onChunk?.(chunk);
			let start = 0;
			for (;;) {
				const eol = chunk.indexOf(10, start);
				if (eol < 0) break;
				checkRecordBytes(offset + eol - lineStart);
				const part = chunk.subarray(start, eol);
				if (tail.length) {
					const bytes = Buffer.concat([...tail, part]);
					tail.length = 0;
					consume(decoder.decode(bytes), lineStart);
				} else consume(decoder.decode(part), lineStart);
				start = eol + 1;
				lineStart = offset + start;
			}
			checkRecordBytes(offset + chunk.length - lineStart);
			if (start < chunk.length) tail.push(Buffer.from(chunk.subarray(start)));
			offset += chunk.length;
		},
		options?.startByteOffset,
	);
	signal?.throwIfAborted();
	if (tail.length || offset !== size) throw new ParentNotReadyError("父转录未写完或核验期间已变化");
}
