import serializeAddonModule from "@xterm/addon-serialize";
import headlessTerminalModule from "@xterm/headless";
import { HostedSessionTerminalModeStateTracker } from "../agent-session-pty-host/wire-protocol/hosted-session-terminal-mode-checkpoint";

import type { TerminalScreenLineSnapshot, TerminalScreenSnapshot } from "./terminal-input-box-reader";

const { SerializeAddon } = serializeAddonModule as typeof import("@xterm/addon-serialize");
const { Terminal } = headlessTerminalModule as typeof import("@xterm/headless");

// 全局「保留最近 2 万行」语义，须与客户端 TERMINAL_SCROLLBACK_LINES
// (web-ui/src/terminal/terminal-options.ts) 一致，且 server ≥ client：mirror 持有完整 scrollback，
// 客户端回收/重连时从这里整段恢复，故服务端不能比客户端短，否则恢复后丢可见历史。
const TERMINAL_SCROLLBACK = 20_000;
// 为上一批未完成的 UTF-8 前缀留出空间，实际的 xterm.write 仍以 16 KiB 为上限。
const MAX_PENDING_UTF8_PREFIX_BYTES = 3;
const MAX_MIRROR_BATCH_BYTES = 16 * 1024 - MAX_PENDING_UTF8_PREFIX_BYTES;
const MAX_MIRROR_WRITE_FRAGMENTS = 256;

export interface TerminalRestoreSnapshot {
	snapshot: string;
	cols: number;
	rows: number;
	// 尚未形成码点的 UTF-8 尾字节不在序列化屏幕里，handover 必须从 host 重读它们。
	pendingUtf8InputByteLength?: number;
	// false 的屏幕仍可显示，但不能当作下一次接管的可信模式来源。
	terminalModesAreKnown?: boolean;
}

export interface TerminalRestoreSnapshotTiming {
	enqueuedAt: number | null;
	queueMs: number | null;
	serializeMs: number | null;
	cacheHit: boolean | null;
}

export interface TerminalRestoreSnapshotRequest {
	isCurrent: () => boolean;
	timing: TerminalRestoreSnapshotTiming;
}

export type TerminalRestoreSnapshotRead =
	| { kind: "ready"; snapshot: TerminalRestoreSnapshot | null; isMirrorCurrent: () => boolean }
	| { kind: "obsolete" };

interface MirrorOutputBatch {
	fragments: { bytes: Buffer; originalChunkEndsHere: boolean }[];
	byteLength: number;
}

interface TerminalStateMirrorOptions {
	onInputResponse?: (data: string) => void;
	onTerminalModesRecovered?: () => void;
}

export class TerminalStateMirror {
	private readonly terminal: InstanceType<typeof Terminal>;
	private readonly serializeAddon = new SerializeAddon();
	private operationQueue: Promise<void> = Promise.resolve();
	private pendingOutputBatch: MirrorOutputBatch | null = null;
	private disposed = false;
	private pendingAuthoritativeReads = 0;
	private mouseReportCoordinateEncodingRestoreEscapeSequence = "";
	// 序列化 20,000 行 scrollback 是一次同步、阻塞事件循环的重活。连续 attach 多个空闲（stalled）终端会把
	// 多次 serialize 背靠背排上事件循环。dirty-flag 缓存：仅当自上次 serialize 以来终端状态确有变化时才重新
	// 序列化，否则直接返回上次结果，让「打开一个没有新输出的终端」从重跑 20k 行坍缩为瞬时命中。
	//
	// 正确性依赖两点严格有序（都挂在同一个 operationQueue 上）：
	//   (1) dirty 只在写入/resize「被应用时」（队列任务体内）置位，绝不在入队时置位——否则一个在
	//       serialize 清位之后才应用的写入会被误清、导致缓存漏掉该写入；
	//   (2) serialize 本身也作为一个队列任务运行，故它只会在此刻之前入队的所有写入应用完成后执行，
	//       且之后到达的写入排在其后、会重新置位 dirty。
	private isSnapshotDirty = true;
	private cachedSnapshot: TerminalRestoreSnapshot | null = null;
	private pendingUtf8InputBytes = Buffer.alloc(0);
	private terminalModeRecoveryTracker: HostedSessionTerminalModeStateTracker | null = null;

	constructor(
		cols: number,
		rows: number,
		private readonly options: TerminalStateMirrorOptions = {},
	) {
		this.terminal = new Terminal({
			allowProposedApi: true,
			cols,
			rows,
			scrollback: TERMINAL_SCROLLBACK,
		});
		this.terminal.loadAddon(this.serializeAddon);
		// SerializeAddon 只保存鼠标跟踪模式；坐标编码必须先恢复，防止分片恢复期间发出旧式二进制报告。
		for (const privateModeSetOrResetFinalCharacter of ["h", "l"]) {
			this.terminal.parser.registerCsiHandler(
				{ prefix: "?", final: privateModeSetOrResetFinalCharacter },
				(terminalPrivateModeParameters) => {
					for (const terminalPrivateModeParameter of terminalPrivateModeParameters) {
						if (
							typeof terminalPrivateModeParameter === "number" &&
							(terminalPrivateModeParameter === 1006 || terminalPrivateModeParameter === 1016)
						) {
							this.mouseReportCoordinateEncodingRestoreEscapeSequence =
								privateModeSetOrResetFinalCharacter === "h" ? `\u001b[?${terminalPrivateModeParameter}h` : "";
						}
					}
					return false;
				},
			);
		}
		this.terminal.parser.registerEscHandler({ final: "c" }, () => {
			this.mouseReportCoordinateEncodingRestoreEscapeSequence = "";
			return false;
		});
		this.terminal.onData((data) => {
			if (!this.disposed) options.onInputResponse?.(data);
		});
	}

	applyOutput(chunk: Buffer): void {
		if (this.disposed) return;
		for (let offset = 0; offset < chunk.length; ) {
			const batch = this.pendingOutputBatch ?? this.enqueueOutputBatch();
			const end = Math.min(chunk.length, offset + MAX_MIRROR_BATCH_BYTES - batch.byteLength);
			batch.fragments.push({
				bytes: Buffer.from(chunk.subarray(offset, end)),
				originalChunkEndsHere: end === chunk.length,
			});
			batch.byteLength += end - offset;
			offset = end;
			if (batch.byteLength === MAX_MIRROR_BATCH_BYTES || batch.fragments.length === MAX_MIRROR_WRITE_FRAGMENTS) {
				this.pendingOutputBatch = null;
			}
		}
	}

	private enqueueOutputBatch(): MirrorOutputBatch {
		const batch: MirrorOutputBatch = { fragments: [], byteLength: 0 };
		// 同步占住 FIFO 位置，开始执行时封口。xterm 的异步写回调负责在批次间让出事件循环。
		void this.enqueueOperation(() => {
			if (this.pendingOutputBatch === batch) this.pendingOutputBatch = null;
			if (this.shouldApplyQueuedChanges()) return this.writeOutputBatch(batch);
		});
		this.pendingOutputBatch = batch;
		return batch;
	}

	private async writeOutputBatch(batch: MirrorOutputBatch): Promise<void> {
		let terminalModesRecovered = false;
		if (this.terminalModeRecoveryTracker) {
			for (const fragment of batch.fragments) {
				this.terminalModeRecoveryTracker.applyOutput(fragment.bytes);
				if (fragment.originalChunkEndsHere && this.terminalModeRecoveryTracker.terminalModesAreKnown) {
					this.terminalModeRecoveryTracker = null;
					terminalModesRecovered = true;
					break;
				}
			}
		}
		const fragments = batch.fragments.map((fragment) => fragment.bytes);
		const prefix = this.pendingUtf8InputBytes;
		if (prefix.length) fragments.unshift(prefix);
		const bytes = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments, batch.byteLength + prefix.length);
		const completeByteLength = this.findCompleteUtf8InputByteLength(bytes);
		this.pendingUtf8InputBytes = Buffer.from(bytes.subarray(completeByteLength));
		if (completeByteLength > 0) {
			await new Promise<void>((resolve) => this.terminal.write(bytes.subarray(0, completeByteLength), resolve));
		}
		this.isSnapshotDirty = true;
		if (terminalModesRecovered && !this.disposed) this.options.onTerminalModesRecovered?.();
	}

	private findCompleteUtf8InputByteLength(bytes: Buffer): number {
		// 某些含 0x80 延续字节的码点跨 write 时会被 xterm 丢弃。镜像保留完整前缀，
		// 接管 checkpoint 仍按该前缀的长度回退并从 host 重读。
		const earliestPossiblePrefix = Math.max(0, bytes.length - MAX_PENDING_UTF8_PREFIX_BYTES);
		for (let index = bytes.length - 1; index >= earliestPossiblePrefix; index--) {
			const byte = bytes[index];
			if ((byte & 0xc0) === 0x80) continue;
			const expectedLength =
				(byte & 0xe0) === 0xc0 ? 2 : (byte & 0xf0) === 0xe0 ? 3 : (byte & 0xf8) === 0xf0 ? 4 : 1;
			if (bytes.length - index < expectedLength) return index;
			break;
		}
		return bytes.length;
	}

	get terminalModesAreKnown(): boolean {
		return this.terminalModeRecoveryTracker === null;
	}

	markTerminalModesUnknownUntilReinitialized(): void {
		if (this.disposed) return;
		void this.enqueueOperation(() => {
			if (!this.shouldApplyQueuedChanges()) return;
			this.terminalModeRecoveryTracker = new HostedSessionTerminalModeStateTracker();
			this.terminalModeRecoveryTracker.markTerminalModesUnknown();
			this.isSnapshotDirty = true;
		});
	}

	resize(cols: number, rows: number): void {
		if (this.disposed) return;
		void this.enqueueOperation(() => {
			if (!this.shouldApplyQueuedChanges() || (cols === this.terminal.cols && rows === this.terminal.rows)) return;
			this.terminal.resize(cols, rows);
			this.isSnapshotDirty = true;
		});
	}

	getSnapshot(): Promise<TerminalRestoreSnapshot> {
		return this.enqueueAuthoritativeRead(() => this.serializeWithCache());
	}

	getSnapshotForRestore({ isCurrent, timing }: TerminalRestoreSnapshotRequest): Promise<TerminalRestoreSnapshotRead> {
		const enqueuedAt = performance.now();
		timing.enqueuedAt = enqueuedAt;
		const isMirrorCurrent = () => !this.disposed;
		return this.enqueueOperation(() => {
			if (!isMirrorCurrent() || !isCurrent()) return { kind: "obsolete" };
			const startedAt = performance.now();
			timing.queueMs = startedAt - enqueuedAt;
			timing.cacheHit = !this.isSnapshotDirty && this.cachedSnapshot !== null;
			try {
				return { kind: "ready", snapshot: this.serializeWithCache(), isMirrorCurrent };
			} finally {
				timing.serializeMs = timing.cacheHit ? 0 : performance.now() - startedAt;
			}
		});
	}

	// 只序列化当前活动屏（scrollback: 0，成本 rows×cols 级），供「提示符就绪判定」这类
	// 只看最后一屏的消费者使用。serialize 是同步的、执行期间阻塞整个事件循环——全量
	// getSnapshot() 最坏序列化 2 万行 scrollback，周期性调用（如 15s stall 扫描）会造成
	// 事件循环尖峰、冻结所有任务的键盘回显；就绪判定语义上本就只按当前视口判定，用本方法。
	getViewportSnapshot(): Promise<TerminalRestoreSnapshot> {
		return this.enqueueAuthoritativeRead(() => ({
			snapshot:
				this.mouseReportCoordinateEncodingRestoreEscapeSequence + this.serializeAddon.serialize({ scrollback: 0 }),
			cols: this.terminal.cols,
			rows: this.terminal.rows,
		}));
	}

	// 按「行 + 软折行标记」读取当前活动屏，供 terminal-input-box-reader 做结构化读框
	// （提示符就绪判定、人机争用让路判定、Ctrl+S 暂存取文）。
	//
	// 为什么不复用 getViewportSnapshot()：那条路返回 serialize() 出来的**带 ANSI 的字符串**，
	// 行边界已被压平、逐行的软折行标记也没了，消费者只能再用正则去屏幕文本里捞特征。
	// 这里直接交出行结构，让消费者按「框的形状」判定，并且能原样取到框内文本（Ctrl+S 暂存需要）。
	//
	// 成本远低于 getViewportSnapshot：只遍历 rows 行、不做序列化，也不吃 serialize 那份
	// 阻塞事件循环的开销。仍排进 operationQueue，保证相对写入严格有序（否则会读到写入尚未
	// 应用的中间态）。
	getScreenSnapshot(options: { includeDimmedTextColumnRanges?: boolean } = {}): Promise<TerminalScreenSnapshot> {
		return this.enqueueAuthoritativeRead(() => this.readScreen(options.includeDimmedTextColumnRanges ?? false));
	}

	private readScreen(includeDimmedTextColumnRanges: boolean): TerminalScreenSnapshot {
		const buffer = this.terminal.buffer.active;
		const lines: TerminalScreenLineSnapshot[] = [];
		let hasNonDimmedTextAfterCursor = false;
		for (let rowOffset = 0; rowOffset < this.terminal.rows; rowOffset += 1) {
			const line = buffer.getLine(buffer.baseY + rowOffset);
			const dimmedTextColumnRanges: [number, number][] = [];
			if (includeDimmedTextColumnRanges && line) {
				let dimmedRangeStart: number | null = null;
				for (let column = 0; column <= this.terminal.cols; column += 1) {
					const cell = column < this.terminal.cols ? line.getCell(column) : undefined;
					const dimmed = Boolean(cell?.isDim());
					if (rowOffset === buffer.cursorY && column > buffer.cursorX && !dimmed && cell?.getChars().trim())
						hasNonDimmedTextAfterCursor = true;
					if (dimmed && dimmedRangeStart === null) dimmedRangeStart = column;
					if (!dimmed && dimmedRangeStart !== null) {
						dimmedTextColumnRanges.push([dimmedRangeStart, column]);
						dimmedRangeStart = null;
					}
				}
			}
			lines.push({
				// translateToString(false)：保留行内空白。输入框的续行缩进与提示符后的 U+00A0
				// 都是有意义的定位信息，去掉就没法剥前缀了。
				text: line?.translateToString(false) ?? "",
				isWrapped: line?.isWrapped ?? false,
				...(includeDimmedTextColumnRanges ? { dimmedTextColumnRanges } : {}),
			});
		}
		const cursor = includeDimmedTextColumnRanges
			? buffer.getLine(buffer.baseY + buffer.cursorY)?.getCell(buffer.cursorX)
			: undefined;
		return {
			lines,
			columnCount: this.terminal.cols,
			cursorRow: buffer.cursorY,
			cursorColumn: buffer.cursorX,
			...(cursor ? { hasNonDimmedTextAfterCursor } : {}),
			...(cursor?.isInverse() && !cursor.isDim() ? { inverseCursorCellWidth: cursor.getWidth() } : {}),
		};
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		// 已入队的非观看者读屏仍可完成；xterm 释放前等最后一次异步 write 回调。
		void this.enqueueOperation(() => this.terminal.dispose());
	}

	private shouldApplyQueuedChanges(): boolean {
		return !this.disposed || this.pendingAuthoritativeReads > 0;
	}

	private enqueueAuthoritativeRead<T>(read: () => T): Promise<T> {
		if (this.disposed) return this.enqueueOperation(read);
		this.pendingAuthoritativeReads += 1;
		return this.enqueueOperation(() => {
			try {
				return read();
			} finally {
				this.pendingAuthoritativeReads -= 1;
			}
		});
	}

	private enqueueOperation<T>(operation: () => T | Promise<T>): Promise<T> {
		this.pendingOutputBatch = null;
		const result = this.operationQueue.then(operation);
		this.operationQueue = result.then(
			() => undefined,
			() => undefined,
		);
		return result;
	}

	private serializeWithCache(): TerminalRestoreSnapshot {
		if (!this.isSnapshotDirty && this.cachedSnapshot !== null) {
			return this.cachedSnapshot;
		}
		const snapshot: TerminalRestoreSnapshot = {
			// 显式封顶 serialize 的 scrollback，使恢复 payload 不超过约定上限（即便 mirror buffer 更大）。
			// 直接决定客户端回收终端后 revisit 的重连+重放成本。
			snapshot:
				this.mouseReportCoordinateEncodingRestoreEscapeSequence +
				this.serializeAddon.serialize({ scrollback: TERMINAL_SCROLLBACK }),
			cols: this.terminal.cols,
			rows: this.terminal.rows,
			...(this.pendingUtf8InputBytes.byteLength > 0
				? { pendingUtf8InputByteLength: this.pendingUtf8InputBytes.byteLength }
				: {}),
			...(!this.terminalModesAreKnown ? { terminalModesAreKnown: false } : {}),
		};
		this.cachedSnapshot = snapshot;
		this.isSnapshotDirty = false;
		return snapshot;
	}
}
