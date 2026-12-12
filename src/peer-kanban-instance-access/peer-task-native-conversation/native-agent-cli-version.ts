// 预检报出两端的 agent CLI 版本：Codex 跨实例续接要求两端数据库结构一致，版本不同时多半 fallback 成全新会话，
// 提前说清楚，用户可以先把两端升到同一版本。读不到（没装、超时）就是 null，不影响预检。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolvePreferredCodexBinary } from "../../codex-conversation-storage/resolve-preferred-codex-binary";

const runExecutable = promisify(execFile);
const CACHE_TTL_MS = 60_000;
let cached: { binary: string; value: string | null; atEpochMs: number } | null = null;

export async function readCodexCliVersionForPeerTaskClaimPreview(): Promise<string | null> {
	const binary = await resolvePreferredCodexBinary({ binary: "codex" });
	if (cached && cached.binary === binary && Date.now() - cached.atEpochMs < CACHE_TTL_MS) return cached.value;
	let value: string | null = null;
	try {
		const { stdout } = await runExecutable(binary, ["--version"], { timeout: 5_000 });
		value = stdout.trim().split("\n")[0]?.slice(0, 80) || null;
	} catch {
		value = null;
	}
	cached = { binary, value, atEpochMs: Date.now() };
	return value;
}
