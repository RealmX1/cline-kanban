import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { afterEach, expect, it, vi } from "vitest";
import { registerUserIntentCommand } from "../../../src/commands/user-intent";
import { recordsPaths, writeJsonFileAtomic } from "../../../src/user-intent-records/records-storage";

vi.mock("../../../src/peer-kanban-instance-access/kanban-instance-identities-for-relation-presentation", () => ({
	readKanbanInstanceIdentitiesForRelationPresentation: async () => ({
		localKanbanInstance: { persistentKanbanInstanceId: "here", displayName: "本地测试机" },
		displayNameByPersistentKanbanInstanceId: new Map([
			["here", "本地测试机"],
			["there", "远端测试机"],
		]),
	}),
}));
let root: string;
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	if (root) await rm(root, { recursive: true, force: true });
});
it("coverage、空搜索和决定查询在不触发收录时也说明设备与会话缺口", async () => {
	root = await mkdtemp(join(tmpdir(), "user-intent-command-"));
	vi.stubEnv("KANBAN_USER_INTENT_RECORDS_STORAGE_ROOT", root);
	await writeJsonFileAtomic(recordsPaths.utteranceCoverage(root), {
		v: 1,
		sessions: {
			"fixture:native": {
				agent: "fixture",
				nativeSessionId: "native",
				status: "unsupported_agent",
				reason: "缺少解析器",
				excludedCounts: {},
			},
			"codex:native": {
				agent: "codex",
				nativeSessionId: "native",
				status: "unreadable",
				reason: "父分片损坏",
				excludedCounts: {},
			},
		},
	});
	let output = "";
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		output += String(chunk);
		return true;
	});
	async function query(...args: string[]) {
		const program = new Command();
		registerUserIntentCommand(program);
		output = "";
		await program.parseAsync(["user-intent", ...args], { from: "user" });
		return output;
	}
	for (const args of [["coverage"], ["search", "--no-collect"], ["decision", "list", "--no-collect"]]) {
		const text = await query(...args);
		expect(text).toContain("本地测试机");
		expect(text).toContain("其他设备均未收录（包括 远端测试机）");
		expect(text).toContain("fixture 1 个");
		expect(text).toContain("codex 1 个");
	}
	expect(JSON.parse(await query("search", "--json", "--no-collect"))).toMatchObject({
		results: [],
		scope: {
			otherDevices: ["远端测试机"],
			otherDevicesIncluded: false,
			incompleteSessionsByAgent: { fixture: 1, codex: 1 },
		},
	});
});
