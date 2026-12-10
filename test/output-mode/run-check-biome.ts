import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { constants } from "node:os";

import { resolveTestOutputMode } from "./test-output-mode.js";

const require = createRequire(import.meta.url);
const biomeEntrypoint = require.resolve("@biomejs/biome/bin/biome");
const args = ["check", "."];
if (resolveTestOutputMode(process.env) === "compact") {
	args.push("--diagnostic-level=error", "--max-diagnostics=none");
}

const result = spawnSync(process.execPath, [biomeEntrypoint, ...args], { stdio: "inherit" });
if (result.error) process.stderr.write(`Biome 启动失败：${result.error.message}\n`);
const signalNumber = result.signal ? constants.signals[result.signal] : undefined;
process.exitCode = result.status ?? (signalNumber === undefined ? 1 : 128 + signalNumber);
