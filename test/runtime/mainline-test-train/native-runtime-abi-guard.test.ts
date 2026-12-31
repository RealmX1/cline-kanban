import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
	compareNodeVersionDirNamesDescending,
	discoverPreferredNodeExecutablePaths,
	formatNativeRuntimeAbiFailureMessage,
	parseNodeMajorVersion,
	probeExternalNodeExecutableAbi,
	probeNativeRuntimeAbiCompatibility,
} from "../../../src/mainline-test-train/native-runtime-abi-guard";

describe("native-runtime-abi-guard", () => {
	it("优先发现专用 Node 26 安装并保留旧版本候选", () => {
		const root = mkdtempSync(join(tmpdir(), "train-node-"));
		try {
			const dirs = [
				".local/share/kanban-local-service/toolchains/node-v26.15.1-darwin-arm64",
				".nvm/versions/node/v24.12.0",
				".local/share/pi-node/node-v22.23.4-darwin-arm64",
			];
			const paths = dirs.map((dir) => {
				const bin = join(root, dir, "bin");
				mkdirSync(bin, { recursive: true });
				const path = join(bin, "node");
				writeFileSync(path, "");
				return path;
			});
			const discovered = discoverPreferredNodeExecutablePaths({ HOME: root });
			expect(discovered[0]).toBe(paths[0]);
			expect(discovered.filter((path) => path.startsWith(`${root}/`))).toEqual(paths);
		} finally {
			rmSync(root, { force: true, recursive: true });
		}
	});

	it("parseNodeMajorVersion 正确解析标准与非标准 Node 版本字符串", () => {
		expect(parseNodeMajorVersion("v22.23.4")).toBe(22);
		expect(parseNodeMajorVersion("v24.1.0")).toBe(24);
		expect(parseNodeMajorVersion("20.18.1")).toBe(20);
		expect(parseNodeMajorVersion("invalid")).toBeNull();
	});

	it("compareNodeVersionDirNamesDescending 按数字语义版本降序排列（v22.23.4 优先于 v22.9.0）", () => {
		const sorted = ["node-v22.9.0-darwin-arm64", "node-v22.23.4-darwin-arm64", "node-v22.10.1-darwin-arm64"].sort(
			compareNodeVersionDirNamesDescending,
		);
		expect(sorted).toEqual(["node-v22.23.4-darwin-arm64", "node-v22.10.1-darwin-arm64", "node-v22.9.0-darwin-arm64"]);
	});

	it("Node >=22 且 better-sqlite3 实探通过时返回 compatible=true（不硬编码 ABI 127）", () => {
		const result = probeNativeRuntimeAbiCompatibility({
			nodeVersion: "v24.2.0",
			modulesAbi: "137",
			executablePath: "/opt/homebrew/bin/node",
			probeBetterSqlite3: () => {
				// 模拟 Node 24 下重新编译且兼容的 better-sqlite3
			},
		});
		expect(result.compatible).toBe(true);
		expect(result.nodeMajor).toBe(24);
		expect(result.modulesAbi).toBe("137");
		expect(result.failureReason).toBeNull();
	});

	it("外部候选 ABI 失败时不再推荐同一个解释器", () => {
		const home = mkdtempSync(join(tmpdir(), "abi-home-"));
		try {
			const dir = join(home, ".nvm/versions/node/v26.15.1/bin");
			mkdirSync(dir, { recursive: true });
			const self = join(dir, "node");
			writeFileSync(self, "");
			const result = probeExternalNodeExecutableAbi(self, home, { HOME: home });
			expect(result.compatible).toBe(false);
			expect(result.suggestedNodePath).not.toBe(self);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
	it("Node 低于 22 时 fail-closed 并给出候选 Node 22 路径", () => {
		const result = probeNativeRuntimeAbiCompatibility({
			nodeVersion: "v20.19.0",
			modulesAbi: "115",
			executablePath: "/usr/local/bin/node",
			probeBetterSqlite3: () => {},
			discoverCandidateNodePaths: () => ["/Users/test/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin/node"],
		});
		expect(result.compatible).toBe(false);
		expect(result.suggestedNodePath).toBe("/Users/test/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin/node");
		expect(result.failureReason).toContain(">=22");
	});

	it("better-sqlite3 ABI 实探抛错时 fail-closed 并输出可执行诊断文案", () => {
		const result = probeNativeRuntimeAbiCompatibility({
			nodeVersion: "v24.11.0",
			modulesAbi: "137",
			executablePath: "/opt/homebrew/bin/node",
			probeBetterSqlite3: () => {
				throw new Error("The module was compiled against NODE_MODULE_VERSION 127. This version requires 137.");
			},
			discoverCandidateNodePaths: () => ["/Users/test/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin/node"],
		});
		expect(result.compatible).toBe(false);
		expect(result.failureReason).toContain("NODE_MODULE_VERSION 127");
		const message = formatNativeRuntimeAbiFailureMessage("train:run", result);
		expect(message).toContain("[train:run]");
		expect(message).toContain("/Users/test/.local/share/pi-node/node-v22.23.4-darwin-arm64/bin");
		expect(message).toContain("不要在共享 node_modules 的任务工作树中覆盖重编 better-sqlite3");
	});

	it("probeExternalNodeExecutableAbi 对不存在的路径 fail-closed 拒绝", () => {
		const result = probeExternalNodeExecutableAbi("/nonexistent/bin/node-99", process.cwd());
		expect(result.compatible).toBe(false);
		expect(result.failureReason).toContain("不存在");
	});
});
