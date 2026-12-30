import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	cancel,
	directory,
	executePrepared,
	get,
	prepare,
	type Request,
	release,
	resume,
	run,
} from "../../../src/external-delegation/engine";
import { parseHostReport, runHost } from "../../../src/external-delegation/hosts";
import { ensureManaged, resumeManaged, startManaged, worker } from "../../../src/external-delegation/managed";
import { materialText, workspaceTool } from "../../../src/external-delegation/workspace";
import { createIsolatedGitTestWorkspaceFixture } from "../../git-repository-mutation-safety/isolated-git-test-workspace-fixture";

let fixture: ReturnType<typeof createIsolatedGitTestWorkspaceFixture>;
let root: string, dir: string;
function request(key: string): Request {
	return { version: 1, key, agent: "codex", model: "fake-model", cwd: root, prompt: "review" };
}
beforeEach(() => {
	fixture = createIsolatedGitTestWorkspaceFixture();
	const home = fixture.isolatedHomeDirectoryPath;
	root = fixture.createNonBareRepository({ repositoryDirectoryName: "candidate" }).repositoryPath;
	dir = join(home, "bin");
	mkdirSync(dir);
	vi.stubEnv("HOME", home);
	vi.stubEnv("PATH", `${dir}:${process.env.PATH}`);
	vi.stubEnv("KANBAN_INTER_WORK_UNIT_RELATION_LEDGER_STORAGE_ROOT", join(home, "ledger"));
	writeFileSync(join(root, "source"), "before");
	writeFileSync(
		join(dir, "codex"),
		`#!/bin/sh
if [ "$1" = login ]; then exit 0; fi
if [ "$1" = debug ]; then echo '{"models":[{"slug":"fake-model"}]}';exit 0; fi
if [ -n "$KANBAN_TASK_ID" ]; then exit 10; fi
echo '{"type":"thread.started","thread_id":"native"}'
case "$*" in
*resume*) case "$*" in *native*) ;; *) exit 12;; esac;;
*exec*) (echo modified >source) 2>/dev/null || :;;
esac
printf '{"type":"item.completed","item":{"type":"agent_message","text":"%s"}}\\n' "$(cat source)"
echo '{"type":"turn.completed"}'
`,
		{ mode: 0o700 },
	);
});
afterEach(() => {
	vi.unstubAllEnvs();
	fixture.cleanup();
});

it("freezes new files, preserves first report, resumes by native identity and rejects a changed key", async () => {
	const input = request("single");
	const record = await prepare(input);
	writeFileSync(join(root, "source"), "after");
	expect(await run(input)).toMatchObject({ status: "completed", report: "before", nativeId: "native" });
	expect(await run(input)).toEqual(get(record.id));
	await expect(run({ ...input, prompt: "different" })).rejects.toThrow("幂等键");
	expect((await resume(record.id, "again")).history).toEqual([
		{ prompt: "review", report: "before" },
		{ prompt: "again", report: "before" },
	]);
	expect(readFileSync(join(directory(record.id), "turn-1.raw"), "utf8")).toContain("before");
});
it("returns a patch without changing the original worktree", async () => {
	const record = await run({ ...request("patch"), access: "isolated-write" });
	expect(record.status, record.error).toBe("completed");
	expect(readFileSync(record.patchFile ?? "", "utf8")).toContain("+modified");
	expect(readFileSync(join(root, "source"), "utf8")).toBe("before");
});
it("isolates model failures and honours cancellation before execution", async () => {
	expect(await run({ ...request("bad"), model: "unknown" })).toMatchObject({
		status: "failed",
		failure: "unavailable",
	});
	const entry = await prepare(request("cancel"));
	cancel(entry.id);
	expect((await executePrepared(entry.id)).status).toBe("cancelled");
	expect((await run(request("ok"))).status).toBe("completed");
});
it("reuses a prepared execution after an ambiguous start and only publishes the original report", async () => {
	const input = { ...request("owned"), taskId: "card" };
	const start = vi.fn().mockRejectedValueOnce(new Error("timeout")).mockResolvedValueOnce({});
	await expect(startManaged(input, start)).rejects.toThrow("timeout");
	const { id } = await startManaged(input, start);
	expect(start.mock.calls[0]).toEqual(start.mock.calls[1]);
	expect((await worker(id)).report).toBe("before");
	await ensureManaged(get(id), start);
	expect(start).toHaveBeenCalledTimes(2);
	await resumeManaged(get(id), "next", async () => {}, start);
	expect(start.mock.calls[2][0].idempotencyKey).not.toBe(start.mock.calls[1][0].idempotencyKey);
	cancel(id, 1);
	expect((await worker(id, 2)).history).toHaveLength(2);
	expect((await release(id)).released).toBe(true);
	await expect(resume(id, "again")).rejects.toThrow("无法安全续接");
	expect(JSON.parse(readFileSync(join(directory(id), "result.json"), "utf8"))).toMatchObject({
		disposition: "agent_review_ready",
		report: "before",
	});
});
it("rejects traversal, links and read-only mutations, then rechecks permission and deduplicates owner commands", async () => {
	const permission = vi.fn().mockResolvedValue(undefined);
	const check = vi.fn().mockResolvedValue(undefined);
	const options = { root, dir, live: true, check, permission, signal: new AbortController().signal };
	const read = workspaceTool({ ...options, writable: false });
	symlinkSync(dir, join(root, "link"));
	await expect(read(randomUUID(), "read", { path: "../secret" })).rejects.toThrow();
	await expect(read(randomUUID(), "read", { path: "link/codex" })).rejects.toThrow();
	await expect(read(randomUUID(), "write", { path: "source", content: "other" })).rejects.toThrow();
	const tool = workspaceTool({ ...options, writable: true });
	await tool(randomUUID(), "write", { path: "source", content: "peer" });
	const call = randomUUID();
	const args = { command: "echo ok >>log && cat source" };
	expect(await tool(call, "command", args)).toBe("peer");
	expect(await tool(call, "command", args)).toBe("peer");
	expect(readFileSync(join(root, "log"), "utf8")).toBe("ok\n");
	expect(permission).toHaveBeenCalledTimes(1);
	await expect(tool(call, "command", { command: "echo changed" })).rejects.toThrow("冲突");
	check.mockRejectedValueOnce(new Error("revoked"));
	await expect(tool(randomUUID(), "read", { path: "source" })).rejects.toThrow("revoked");
});
it("parses provider-specific terminal evidence and rejects partial output", () => {
	expect(
		parseHostReport(
			"claude",
			'{"type":"result","subtype":"success","result":"ok","session_id":"session","modelUsage":{"actual":{}}}',
		),
	).toMatchObject({ model: "actual", nativeId: "session", report: "ok" });
	expect(
		parseHostReport(
			"agy",
			'{"event":"result","result":{"status":"SUCCESS","response":"ok","conversation_id":"abc"}}',
		),
	).toMatchObject({ nativeId: "abc", report: "ok" });
	expect(parseHostReport("kimi", '{"role":"assistant","content":[{"text":"final"}],"sessionId":"id"}')).toMatchObject({
		report: "final",
		nativeId: "id",
	});
	expect(() =>
		parseHostReport("codex", '{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}'),
	).toThrow();
	expect(() => parseHostReport("claude", '{"type":"result","subtype":"error","result":"login"}')).toThrow();
});

it.each(["claude", "agy", "kimi"] as const)(
	"launches a fake %s and binds continuation to the previous session",
	async (agent) => {
		const output = {
			claude: '{"type":"result","subtype":"success","result":"ok","session_id":"native"}',
			agy: '{"event":"result","result":{"status":"SUCCESS","response":"ok","conversation_id":"native"}}',
			kimi: '{"role":"assistant","content":"ok","session_id":"native"}',
		}[agent];
		const option = { claude: "--resume", agy: "--conversation", kimi: "--session" }[agent];
		const mode = { claude: "--restricted", agy: "--mode plan", kimi: "--plan" }[agent];
		writeFileSync(
			join(dir, agent),
			`#!/bin/sh
case "$*" in *"${mode}"*) ;; *) exit 6;; esac
case "$*" in *"${option} native"*) ;; *) exit 7;; esac
echo '${output}'
`,
			{ mode: 0o700 },
		);
		const work = join(fixture.isolatedHomeDirectoryPath, "storage", "execution", "candidate");
		mkdirSync(work, { recursive: true });
		expect(
			await runHost(
				{ agent, models: [], available: true },
				{ owner: root, cwd: work, prompt: "again", nativeId: "native", write: false },
				new AbortController().signal,
			),
		).toMatchObject({ nativeId: "native", report: "ok" });
	},
);

it("rejects secrets in absolute or linked material paths and cancels idle prepared requests", async () => {
	const folder = join(fixture.isolatedHomeDirectoryPath, ".aws");
	mkdirSync(folder);
	writeFileSync(join(folder, "config"), "private");
	symlinkSync(folder, join(dir, "material"));
	for (const file of [join(folder, "config"), join(dir, "material", "config")]) {
		await expect(materialText(root, [file])).rejects.toThrow("敏感");
	}
	const entry = await prepare(request("not-started"));
	expect(cancel(entry.id).status).toBe("cancelled");
});

it("preserves failed command output, handles nested paths and rejects oversized edits", async () => {
	const tool = workspaceTool({
		root,
		dir,
		live: true,
		writable: true,
		check: async () => {},
		permission: async () => {},
		signal: new AbortController().signal,
	});
	const id = randomUUID();
	const args = { command: "echo failed-test >>attempts; echo diagnostic; exit 1" };
	expect(await tool(id, "command", args)).toContain("diagnostic");
	expect(await tool(id, "command", args)).toContain("diagnostic");
	expect(readFileSync(join(root, "attempts"), "utf8")).toBe("failed-test\n");
	await tool(randomUUID(), "write", { path: "./docs/new/file", content: "saved" });
	expect(await tool(randomUUID(), "read", { path: "./docs/new/file" })).toBe("saved");
	writeFileSync(join(root, "large"), "x".repeat(524289));
	await expect(tool(randomUUID(), "write", { path: "large", content: "partial" })).rejects.toThrow();
});

it("accepts static references in patches without admitting actual quota readings", async () => {
	const file = join(root, "review.patch");
	const patch =
		"diff --git a/item b/item\n--- a/item\n+++ b/item\n@@ -1 +1 @@\n+const name='kanban-quota-control-plane';\n";
	writeFileSync(file, patch);
	expect(await materialText(root, [file])).toContain(patch);
	writeFileSync(file, `${patch}+weekly quota remaining 33%`);
	await expect(materialText(root, [file])).rejects.toThrow("配额");
});

it("keeps a failed handoff recoverable and honours the supervisor revocation marker", async () => {
	const start = vi.fn().mockResolvedValue({});
	const { id } = await startManaged({ ...request("retry"), taskId: "owner" }, start);
	const original = await worker(id);
	start.mockRejectedValueOnce(new Error("lost receipt"));
	await expect(resumeManaged(original, "retry this", async () => {}, start)).rejects.toThrow("lost receipt");
	expect(get(id)).toMatchObject({ status: "failed", error: expect.stringContaining("未确认") });
	await ensureManaged(get(id), start);
	expect(start.mock.calls[2]).toEqual(start.mock.calls[1]);
	const marker = join(dir, "revoke");
	vi.stubEnv("KANBAN_COMMAND_EXECUTION_REVOCATION_FILE", marker);
	writeFileSync(marker, "revoked");
	expect((await worker(id, 2)).status).toBe("cancelled");
	expect(JSON.parse(readFileSync(join(directory(id), "result-2.json"), "utf8"))).toMatchObject({
		disposition: "cancelled",
	});
});
