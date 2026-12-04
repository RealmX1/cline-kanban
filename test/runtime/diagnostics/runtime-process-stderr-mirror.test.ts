import { existsSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	buildRuntimeProcessStderrMirrorSegmentFileName,
	installRuntimeProcessStderrMirror,
	isRuntimeProcessStderrMirrorSegmentFileName,
	normalizeRuntimeProcessStderrLineForMirror,
	type RuntimeProcessStderrMirrorHandle,
} from "../../../src/diagnostics/runtime-process-stderr-mirror";
import { listRuntimeProcessStderrMirrorSegments } from "../../../src/diagnostics/runtime-process-stderr-mirror-log-reader";
import { createTempDir } from "../../utilities/temp-dir";

const PROCESS_STARTED_AT_ISO = "2026-11-28T13:26:27.139Z";

// 假的 stderr：记录真实写出的内容，用来断言镜像不改变原有输出。
function createFakeStderr() {
	const written: string[] = [];
	const stream = {
		write(chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean {
			written.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
			const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
			if (typeof done === "function") (done as () => void)();
			return true;
		},
	};
	return { stream, written };
}

function readMirroredLines(directoryPath: string): string[] {
	return readdirSync(directoryPath)
		.filter(isRuntimeProcessStderrMirrorSegmentFileName)
		.sort()
		.flatMap((fileName) => readFileSync(join(directoryPath, fileName), "utf8").split("\n"))
		.filter((line) => line.length > 0);
}

describe("runtime process stderr mirror", () => {
	let tempDir: { path: string; cleanup: () => void };
	let handle: RuntimeProcessStderrMirrorHandle | null = null;
	let clock = Date.UTC(2026, 10, 28, 13, 30, 0);

	beforeEach(() => {
		tempDir = createTempDir("kanban-stderr-mirror-");
		clock = Date.UTC(2026, 10, 28, 13, 30, 0);
	});

	afterEach(() => {
		handle?.uninstall();
		handle = null;
		tempDir.cleanup();
	});

	function install(overrides: Partial<Parameters<typeof installRuntimeProcessStderrMirror>[0]> = {}) {
		const fake = createFakeStderr();
		handle = installRuntimeProcessStderrMirror({
			stream: fake.stream,
			directoryPath: tempDir.path,
			processId: 4242,
			processStartedAtIso: PROCESS_STARTED_AT_ISO,
			resolveFileNameLabel: () => "p3484",
			header: { kanbanVersion: "test" },
			nowEpochMs: () => clock,
			enforceRetentionPeriodically: false,
			...overrides,
		});
		return fake;
	}

	it("每行加时间戳落盘，原有 stderr 输出一字不变；第一行是带 pid 与启动时刻的文件头", () => {
		const fake = install();
		fake.stream.write("[warn] [agent-session-retention] taskId=abc reason=x\n");
		fake.stream.write(Buffer.from("[error] second line\n"));
		expect(fake.written).toEqual(["[warn] [agent-session-retention] taskId=abc reason=x\n", "[error] second line\n"]);

		const [fileName] = readdirSync(tempDir.path).filter(isRuntimeProcessStderrMirrorSegmentFileName);
		expect(fileName).toBe("2026-11-28T13-26-27-139Z-pid4242-p3484.log");
		const lines = readMirroredLines(tempDir.path);
		expect(JSON.parse(lines[0] ?? "null")).toMatchObject({
			kind: "kanban-runtime-process-stderr-mirror-segment-header",
			processId: 4242,
			processStartedAtIso: PROCESS_STARTED_AT_ISO,
			segmentOrdinal: 1,
			kanbanVersion: "test",
		});
		expect(lines.slice(1)).toEqual([
			"2026-11-28T13:30:00.000Z [warn] [agent-session-retention] taskId=abc reason=x",
			"2026-11-28T13:30:00.000Z [error] second line",
		]);
	});

	it("跨 chunk 的半行拼成一整行；没有任何 stderr 写入时不建空文件", () => {
		const fake = install();
		expect(readdirSync(tempDir.path)).toEqual([]);
		fake.stream.write("[warn] first ");
		fake.stream.write("half\n[warn] next");
		fake.stream.write(" line\n");
		expect(readMirroredLines(tempDir.path).slice(1)).toEqual([
			"2026-11-28T13:30:00.000Z [warn] first half",
			"2026-11-28T13:30:00.000Z [warn] next line",
		]);
	});

	it("剥离 ANSI 与 spinner 重画，只留人眼最终看到的文本；密钥形态的子串脱敏", () => {
		expect(normalizeRuntimeProcessStderrLineForMirror("\u001b[31m[error]\u001b[0m boom")).toBe("[error] boom");
		expect(normalizeRuntimeProcessStderrLineForMirror("⠋ Stopping\r⠙ Stopping\r✔ Stopped")).toBe("✔ Stopped");
		expect(normalizeRuntimeProcessStderrLineForMirror("\u001b[2K\r")).toBeNull();
		expect(normalizeRuntimeProcessStderrLineForMirror("windows line\r")).toBe("windows line");
		expect(normalizeRuntimeProcessStderrLineForMirror("Authorization: Bearer abc.def.ghi")).toBe(
			"Authorization: Bearer [REDACTED]",
		);
	});

	it("超过每秒上限的行丢弃并计数，下一个时间窗补写一行说明", () => {
		const fake = install({ maxLinesPerSecond: 2 });
		for (let index = 0; index < 5; index += 1) fake.stream.write(`[warn] flood ${index}\n`);
		clock += 1_000;
		fake.stream.write("[warn] after flood\n");
		const lines = readMirroredLines(tempDir.path).slice(1);
		expect(lines).toEqual([
			"2026-11-28T13:30:00.000Z [warn] flood 0",
			"2026-11-28T13:30:00.000Z [warn] flood 1",
			"2026-11-28T13:30:01.000Z [stderr-mirror] dropped 3 lines over the 2/s limit",
			"2026-11-28T13:30:01.000Z [warn] after flood",
		]);
		expect(handle?.getDroppedLineCount()).toBe(3);
		// 真实 stderr 不受限速影响。
		expect(fake.written).toHaveLength(6);
	});

	it("分段超过上限时换到下一段，新段同样以文件头开始", () => {
		const fake = install({ segmentMaxBytes: 400 });
		for (let index = 0; index < 6; index += 1) fake.stream.write(`[warn] ${"x".repeat(60)} ${index}\n`);
		const fileNames = readdirSync(tempDir.path).filter(isRuntimeProcessStderrMirrorSegmentFileName).sort();
		expect(fileNames.length).toBeGreaterThan(1);
		expect(fileNames).toContain("2026-11-28T13-26-27-139Z-pid4242-p3484.2.log");
		const secondSegmentFirstLine = readFileSync(
			join(tempDir.path, "2026-11-28T13-26-27-139Z-pid4242-p3484.2.log"),
			"utf8",
		).split("\n")[0];
		expect(JSON.parse(secondSegmentFirstLine ?? "null")).toMatchObject({ segmentOrdinal: 2 });
	});

	it("note 只写镜像文件，不写真实 stderr", () => {
		const fake = install();
		handle?.recordNote("runtime_listening", { port: 3484 });
		expect(fake.written).toEqual([]);
		expect(readMirroredLines(tempDir.path).at(-1)).toBe(
			'2026-11-28T13:30:00.000Z [stderr-mirror] runtime_listening {"port":3484}',
		);
	});

	it("镜像自身写失败时停用自己，绝不递归写 stderr，也不影响原有输出", () => {
		const fake = install({ directoryPath: join(tempDir.path, "file-not-dir", "nested") });
		// 让目录路径的父级是一个普通文件：mkdir 必然失败。
		writeFileSync(join(tempDir.path, "file-not-dir"), "occupied");
		fake.stream.write("[warn] still printed\n");
		fake.stream.write("[warn] still printed again\n");
		expect(fake.written).toEqual(["[warn] still printed\n", "[warn] still printed again\n"]);
		expect(handle?.getDisabledReason()).toMatch(/^open_failed:/u);
	});

	it("uninstall 还原 write 并落下未结束的半行", () => {
		const fake = install();
		const interceptedWrite = fake.stream.write;
		fake.stream.write("[warn] no trailing newline");
		handle?.uninstall();
		handle = null;
		expect(fake.stream.write).not.toBe(interceptedWrite);
		expect(readMirroredLines(tempDir.path).at(-1)).toBe("2026-11-28T13:30:00.000Z [warn] no trailing newline");
	});

	it("文件名格式可被保留策略识别", () => {
		const fileName = buildRuntimeProcessStderrMirrorSegmentFileName({
			processStartedAtIso: PROCESS_STARTED_AT_ISO,
			processId: 1,
			label: "pAuto",
			segmentOrdinal: 7,
		});
		expect(fileName).toBe("2026-11-28T13-26-27-139Z-pid1-pauto.7.log");
		expect(isRuntimeProcessStderrMirrorSegmentFileName(fileName)).toBe(true);
		expect(isRuntimeProcessStderrMirrorSegmentFileName("fatal-reports")).toBe(false);
	});

	// 一个一定不存在的 pid（超出 macOS / Linux 的默认 pid 上限）。
	const DEAD_PROCESS_ID = 2_000_000_000;

	function writeAgedSegment(fileName: string, ageDays: number): string {
		const filePath = join(tempDir.path, fileName);
		writeFileSync(filePath, `${"x".repeat(1_000)}\n`);
		const agedAtSeconds = (Date.now() - ageDays * 24 * 60 * 60 * 1000) / 1000;
		utimesSync(filePath, agedAtSeconds, agedAtSeconds);
		return filePath;
	}

	it("保留策略不删另一个仍在运行的实例正在写的那一段；已退出实例的旧段照删", async () => {
		const liveOtherInstanceSegment = writeAgedSegment(`2026-11-01T00-00-00-000Z-pid${process.pid}-p3485.log`, 60);
		const deadInstanceSegment = writeAgedSegment(`2026-11-01T00-00-00-000Z-pid${DEAD_PROCESS_ID}-p3486.log`, 60);
		install({ retentionPolicy: { minRetainDays: 0, maxTotalBytes: 1, hardCapBytes: 1 } });
		await handle?.enforceRetentionNow();
		expect(existsSync(liveOtherInstanceSegment)).toBe(true);
		expect(existsSync(deadInstanceSegment)).toBe(false);
	});

	it("换段时立即执行一次保留策略，持续刷屏时硬上限不必等 6 小时周期", async () => {
		const deadInstanceSegment = writeAgedSegment(`2026-11-01T00-00-00-000Z-pid${DEAD_PROCESS_ID}-p3486.log`, 60);
		const fake = install({
			segmentMaxBytes: 400,
			retentionPolicy: { minRetainDays: 0, maxTotalBytes: 1, hardCapBytes: 1 },
		});
		const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			for (let index = 0; index < 6; index += 1) fake.stream.write(`[warn] ${"x".repeat(60)} ${index}\n`);
			await vi.waitFor(() => expect(existsSync(deadInstanceSegment)).toBe(false));
		} finally {
			stderrSpy.mockRestore();
		}
	});

	it("端口标签变了（启动途中换过端口）就换段；按端口读取以整次运行为单位", async () => {
		let label = "p3484";
		const fake = install({ resolveFileNameLabel: () => label });
		fake.stream.write("[warn] before listening\n");
		label = "p3490";
		handle?.rolloverIfFileNameLabelChanged();
		fake.stream.write("[warn] after listening\n");
		handle?.rolloverIfFileNameLabelChanged();
		const fileNames = readdirSync(tempDir.path).filter(isRuntimeProcessStderrMirrorSegmentFileName).sort();
		expect(fileNames).toEqual([
			"2026-11-28T13-26-27-139Z-pid4242-p3484.log",
			"2026-11-28T13-26-27-139Z-pid4242-p3490.2.log",
		]);
		const listed = await listRuntimeProcessStderrMirrorSegments({ port: 3490, directoryPath: tempDir.path });
		expect(listed.map((segment) => segment.fileName).sort()).toEqual(fileNames);
		await expect(
			listRuntimeProcessStderrMirrorSegments({ port: 3484, directoryPath: tempDir.path }),
		).resolves.toEqual([]);
	});

	it("退出（卸载）前补写被限速丢弃的说明与没有换行结尾的半行", () => {
		const fake = install({ maxLinesPerSecond: 1 });
		fake.stream.write("[warn] first\n[warn] dropped\n[warn] partial");
		handle?.uninstall();
		handle = null;
		expect(readMirroredLines(tempDir.path).slice(1)).toEqual([
			"2026-11-28T13:30:00.000Z [warn] first",
			"2026-11-28T13:30:00.000Z [stderr-mirror] dropped 1 lines over the 1/s limit",
			"2026-11-28T13:30:00.000Z [warn] partial",
		]);
	});

	it("开启 Node 原生 fatal report 时排除环境变量，报告目录权限为 0700", () => {
		const previous = {
			directory: process.report.directory,
			reportOnFatalError: process.report.reportOnFatalError,
			excludeEnv: process.report.excludeEnv,
		};
		try {
			install({ enableNodeFatalErrorReport: true });
			expect(process.report.excludeEnv).toBe(true);
			expect(process.report.reportOnFatalError).toBe(true);
			expect(statSync(join(tempDir.path, "fatal-reports")).mode & 0o777).toBe(0o700);
		} finally {
			process.report.directory = previous.directory;
			process.report.reportOnFatalError = previous.reportOnFatalError;
			process.report.excludeEnv = previous.excludeEnv;
		}
	});
});
