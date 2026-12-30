/**
 * 在 tsx、列车 CLI 和报告模块加载前完成选择，顶层仅依赖 Node 内置模块。
 * 本机控制器副本与可用性观察均不能充当完整验证的证明。
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	cpSync,
	existsSync,
	fstatSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const entries = { run: "run-mainline-test-train.ts", trigger: "trigger-mainline-test-train-debounced.ts" };
const runtime = [process.platform, process.arch, process.version, process.versions.modules].join("-");
const digest = /^[a-f0-9]{64}$/u;
const commitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;

function git(root, ...args) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	return execFileSync("git", ["--no-replace-objects", "--no-optional-locks", "-C", root, ...args], {
		encoding: "utf8",
		timeout: 10_000,
		stdio: ["ignore", "pipe", "ignore"],
		env: { ...env, GIT_TERMINAL_PROMPT: "0" },
	}).trim();
}

export function controllerDirectory(gitCommonDirectory) {
	// 可执行材料只读本机受信仓库私有区，不从共享收据、临时诊断目录或远端下载运行。
	return join(gitCommonDirectory, "kanban-train-controller", runtime);
}

/** 独立 Git 目录可以在任意位置。只认主工作树自己的 git-dir，不允许派生工作树发布可执行副本或告警。 */
export function mainControllerGitDirectory(root) {
	try {
		const [top, local, common] = git(
			root,
			"rev-parse",
			"--path-format=absolute",
			"--show-toplevel",
			"--absolute-git-dir",
			"--git-common-dir",
		).split("\n");
		const canonical = realpathSync(root);
		if (
			realpathSync(top) !== canonical ||
			realpathSync(process.cwd()) !== canonical ||
			realpathSync(local) !== realpathSync(common) ||
			git(root, "symbolic-ref", "HEAD") !== "refs/heads/main"
		)
			return null;
		return realpathSync(common);
	} catch {
		return null;
	}
}

function enabled(root) {
	return (
		git(
			root,
			"config",
			"--local",
			"--bool",
			"--default",
			"true",
			"--get",
			"kanban.mainlineTestTrain.stableController",
		) === "true"
	);
}

function read(path) {
	try {
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const stat = fstatSync(fd);
			if (!stat.isFile() || stat.size > 1024 * 1024) return null;
			return JSON.parse(readFileSync(fd, "utf8"));
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
}

function write(path, value) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.${randomUUID()}.tmp`;
	writeFileSync(temporary, JSON.stringify(value), { mode: 0o600, flag: "wx" });
	try {
		renameSync(temporary, path);
	} catch (error) {
		rmSync(temporary, { force: true });
		throw error;
	}
}

// 只固定证明、执行覆盖与协调契约。测试文件、业务代码、依赖和报告都取实际候选。
function contract(root) {
	const hash = createHash("sha256");
	for (const file of [
		"src/validation-cache/core-commit-validation-suite-catalog.ts",
		"src/validation-cache/full-test-suite-host-tool-preflight.ts",
		"src/validation-cache/shared-validation-receipt-store.ts",
		"src/core/packaged-browser-acceptance-receipt-contract.ts",
		"src/validation-cache/packaged-browser-acceptance-receipt-store.ts",
		"src/mainline-test-train/mainline-test-train-watermark-store.ts",
		"src/mainline-test-train/packaged-targets.ts",
		"src/mainline-test-train/packaged-integration.ts",
		"src/mainline-test-train/integration-results.ts",
		"src/cross-device-sync/public-first.ts",
		"src/cross-device-sync/train-proofs.ts",
		"src/cross-device-sync/train-lease.ts",
		"src/cross-device-sync/train-integration.ts",
		"src/cross-device-sync/train-environment.ts",
		"test/utilities/host-test-resource-concurrency-gate.ts",
		"test/git-repository-mutation-safety/run-test-projects-with-invoking-repository-mutation-canary.ts",
		"test/mainline-test-train-policy.json",
	]) {
		hash
			.update(file)
			.update("\0")
			.update(readFileSync(join(root, file)))
			.update("\0");
	}
	const web = read(join(root, "web-ui", "package.json"));
	if (!web) throw new Error("缺少 Web 验证契约");
	hash.update(
		JSON.stringify([
			Boolean(web.devDependencies?.["@playwright/test"] || web.dependencies?.["@playwright/test"]),
			existsSync(join(root, "web-ui", "playwright.packaged.config.ts")),
			web.scripts?.test,
			web.scripts?.typecheck,
		]),
	);
	const scripts = read(join(root, "package.json"))?.scripts;
	for (const key of [
		"test:full",
		"test:guarded",
		"test:policy",
		"web:test:full",
		"web:typecheck",
		"typecheck",
		"lint",
	]) {
		if (!scripts?.[key]) throw new Error(`列车命令缺失 ${key}`);
		hash.update(JSON.stringify([scripts[`pre${key}`], scripts[key], scripts[`post${key}`]]));
	}
	return hash.digest("hex");
}

function fingerprint(root) {
	const hash = createHash("sha256");
	function scan(relative) {
		const path = join(root, relative);
		const stat = lstatSync(path);
		if (stat.isDirectory()) {
			for (const name of readdirSync(path).sort()) scan(join(relative, name));
		} else if (stat.isFile()) {
			hash.update(JSON.stringify([relative, stat.size])).update(readFileSync(path));
		} else throw new Error("稳定列车执行器含未固定的外部引用");
	}
	scan("");
	return hash.digest("hex");
}

export function isStableController(entry = process.argv[1]) {
	return Boolean(entry && /^verified-(?:run|trigger)\.mjs$/u.test(basename(entry)));
}

// 两个调用方都是 src/mainline-test-train 模块。回退包中 import.meta.url 指向 Git 私有目录。
export function trainHostRepositoryRoot(moduleUrl, entry = process.argv[1]) {
	return isStableController(entry) ? resolve(process.cwd()) : resolve(dirname(fileURLToPath(moduleUrl)), "../..");
}

export function compatibleTrainController(targetRoot, entry = process.argv[1]) {
	if (!isStableController(entry)) return true;
	try {
		const record = read(join(dirname(entry), "controller.json"));
		return record?.version === 1 && record.runtime === runtime && record.contract === contract(targetRoot);
	} catch {
		return false;
	}
}

/** 仅规范主仓干净 main 的真实执行可更新本机稳定版本，任务工作树和部署检出均不具备此资格。 */
export function controllerSource(gitCommonDirectory) {
	try {
		const root = realpathSync(process.cwd());
		if (
			!process.argv[1] ||
			!Object.values(entries).some((name) => resolve(process.argv[1]) === join(root, "scripts", name))
		)
			return null;
		if (!enabled(root) || mainControllerGitDirectory(root) !== gitCommonDirectory) return null;
		if (git(root, "status", "--porcelain", "--", "scripts", "src", "test", "package*.json", "tsconfig*.json"))
			return null;
		return git(root, "rev-parse", "--verify", "HEAD");
	} catch {
		return null;
	}
}

// 用独立进程只导入模块，绝不调用其 main。信号、超时和宿主故障不被解释为可重试的模块故障。
function probe(root, command) {
	const result = spawnSync(process.execPath, [...command, "--eval", 'process.stdout.write("ready")'], {
		cwd: root,
		encoding: "utf8",
		timeout: 30_000,
		killSignal: "SIGKILL",
	});
	if (result.error || result.signal || result.status === null) throw new Error("列车执行器加载探针被中断，未启动列车");
	if (result.status === 0 && result.stdout.endsWith("ready")) return true;
	if (result.status !== 1) throw new Error("列车加载探针未正常完成，保留现场，不重试命令");
	return false;
}

/** 仅在完整绿灯发布后制作副本。打包失败不能撤销当前结果，也不能挤掉上一份可用副本。 */
export function preserveTrainController({ gitCommonDirectory, source, targetRoot, runId, target, startedAt }) {
	if (!source || !commitId.test(source) || source !== controllerSource(gitCommonDirectory)) return;
	const root = realpathSync(process.cwd());
	const dir = controllerDirectory(gitCommonDirectory);
	const current = join(dir, "verified.json");
	const expected = contract(root);
	if (expected !== contract(targetRoot)) return;
	const previous = read(current);
	if (previous?.startedAt > startedAt) return;
	if (
		previous?.version === 1 &&
		previous.runtime === runtime &&
		previous.source === source &&
		digest.test(previous.digest) &&
		existsSync(join(dir, previous.digest)) &&
		fingerprint(join(dir, previous.digest)) === previous.digest
	) {
		write(current, { ...previous, runId, target, startedAt });
		return;
	}
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const temporary = mkdtempSync(join(dir, ".candidate-"));
	try {
		const require = createRequire(join(root, "package.json"));
		// JS 同步 API 在 worker 意外结束时可能一直卡在 Atomics.wait。直接调用本仓二进制并限制归档时长。
		execFileSync(
			require.resolve("esbuild/bin/esbuild"),
			[
				...Object.entries(entries).map(([key, file]) => `engine-${key}=${join(root, "scripts", file)}`),
				"--bundle",
				"--platform=node",
				"--target=node22",
				"--format=esm",
				`--outdir=${temporary}`,
				"--out-extension:.js=.mjs",
				"--external:better-sqlite3",
				"--external:@napi-rs/keyring",
				"--external:typescript",
				'--banner:js=import { createRequire as makeRequire } from "node:module"; const require = makeRequire(import.meta.url);',
			],
			{ cwd: root, timeout: 30_000, killSignal: "SIGKILL", stdio: "pipe" },
		);
		// 原生绑定必须留在文件系统。不可链接到将被下一轮 npm install 改写的主仓 node_modules。
		for (const name of [
			"better-sqlite3/lib",
			"better-sqlite3/package.json",
			"better-sqlite3/build/Release/better_sqlite3.node",
			"bindings",
			"file-uri-to-path",
			"@napi-rs/keyring",
			`@napi-rs/keyring-${process.platform}-${process.arch}`,
			"typescript/lib/typescript.js",
			"typescript/package.json",
		]) {
			// 每个包单独软链时，复制其实际目录。内部未固定的外部引用仍由 fingerprint 拒绝。
			cpSync(realpathSync(join(root, "node_modules", name)), join(temporary, "node_modules", name), {
				recursive: true,
			});
		}
		write(join(temporary, "controller.json"), { version: 1, runtime, contract: expected });
		for (const key of Object.keys(entries)) {
			// bundle 中其他模块也可能按 argv[1] === import.meta.url 判断是否是其入口（如 Git canary）。
			// 独立入口只显式调用列车，避免触发捆绑进来的 CLI。
			const path = join(temporary, `verified-${key}.mjs`);
			writeFileSync(path, `import { start } from "./engine-${key}.mjs";\nif (process.argv[1]) await start();\n`, {
				mode: 0o600,
			});
			const url = pathToFileURL(path).href;
			if (!probe(root, ["--import", url])) throw new Error("稳定列车副本加载失败");
		}
		execFileSync(process.execPath, ["-e", 'new (require("better-sqlite3"))(":memory:").close()'], {
			cwd: temporary,
			timeout: 10_000,
			stdio: "ignore",
		});
		if (source !== controllerSource(gitCommonDirectory) || read(current)?.startedAt > startedAt) return;
		const key = fingerprint(temporary);
		if (existsSync(join(dir, key)) && fingerprint(join(dir, key)) !== key) {
			// 保留受损副本供排查，允许后续完整成功重新固定同一版本。
			renameSync(join(dir, key), join(dir, `.damaged-${randomUUID()}`));
		}
		if (!existsSync(join(dir, key))) renameSync(temporary, join(dir, key));
		if (fingerprint(join(dir, key)) !== key) throw new Error("稳定列车副本摘要不一致");
		write(current, { version: 1, digest: key, source, runId, target, startedAt, runtime });
		// 只清理本组件创建且已退出轮换的版本，给在途长列车保留旧入口。
		for (const name of readdirSync(dir)) {
			if (!digest.test(name) || name === key || name === previous?.digest) continue;
			const path = join(dir, name);
			if (Date.now() - lstatSync(path).mtimeMs > 7 * 86_400_000 && read(current)?.digest !== name)
				rmSync(path, { recursive: true, force: true });
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}

// 控制器和依赖仍按精确版本固定。可用性属于同机列车，Node 补丁版本或 ABI 不同的看板和规划器
// 也要看到最新观察。沿用既有目录和文件格式，绝不跨运行环境读取候选执行器。
function latestObservation(dir) {
	const prefix = `${process.platform}-${process.arch}-v`;
	let latest = null;
	try {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
			const major = /^(\d+)\.\d+\.\d+(?:-[\w.-]+)?-\d+$/u.exec(entry.name.slice(prefix.length))?.[1];
			if (!major) continue;
			const item = read(join(dir, entry.name, "health.json"));
			if (
				!Number.isSafeInteger(item?.at) ||
				item.at < 0 ||
				!["current", "fallback", "unavailable"].includes(item.status)
			)
				continue;
			if (!latest || item.at > latest.at || (item.at === latest.at && item.status === "unavailable"))
				latest = { ...item, platformKey: `${process.platform}-${process.arch}-node${major}` };
		}
	} catch {
		// 首次使用还没有归档或观测目录。
	}
	return latest;
}

export function readControllerHealth(gitCommonDirectory) {
	const dir = controllerDirectory(gitCommonDirectory);
	const previous = read(join(dir, "verified.json"));
	const health = latestObservation(dirname(dir));
	return {
		platformKey: health?.platformKey ?? null,
		status: ["current", "fallback", "unavailable"].includes(health?.status) ? health.status : "unknown",
		observedAtMs: Number.isSafeInteger(health?.at) && health.at >= 0 ? health.at : null,
		pendingSinceMs: Number.isSafeInteger(health?.since) && health.since >= 0 ? health.since : null,
		lastUnavailableAtMs: Number.isSafeInteger(health?.lastBlocked)
			? health.lastBlocked
			: health?.status === "unavailable"
				? health.at
				: null,
		firstObservedLocalTip: commitId.test(health?.first) ? health.first : null,
		lastObservedLocalTip: commitId.test(health?.last) ? health.last : null,
		verifiedSource: commitId.test(previous?.source) ? previous.source : null,
		verifiedTarget: commitId.test(previous?.target) ? previous.target : null,
	};
}

// 启动失败时不解析远端配置或抓取。这里仅保留本机观测的等待起点。可用时仍由列车复核公开主线和水位。
export function observeAvailability(common, status) {
	if (!common) return;
	try {
		const previous = readControllerHealth(common);
		if (status === "current" && previous.status !== "unavailable" && previous.status !== "fallback") return;
		const at = Date.now();
		const blocked = status === "unavailable";
		const observed = blocked ? git(common, "rev-parse", "--verify", "refs/heads/main^{commit}") : null;
		write(join(controllerDirectory(common), "health.json"), {
			status,
			at,
			since: previous.pendingSinceMs ?? (blocked ? at : null),
			lastBlocked: blocked ? at : previous.lastUnavailableAtMs,
			first: previous.firstObservedLocalTip ?? observed,
			last: observed ?? previous.lastObservedLocalTip,
		});
	} catch {
		// 无法观测不影响本次启动，也不改变已发布结论。
	}
}

/** 恢复加载不等于恢复覆盖。只有整趟发布通过后才消费这次等待观察，保留期间新出现的故障。 */
export function observeControllerCoverage(gitCommonDirectory, startedAt, target, stable, remoteFirst = false) {
	const health = readControllerHealth(gitCommonDirectory);
	if (health.lastUnavailableAtMs > startedAt) return;
	// Remote-first 的权威目标已由列车抓取并核实。偏离它的本地分支不能否决本次完整覆盖。
	if (!remoteFirst && health.lastObservedLocalTip) {
		try {
			git(gitCommonDirectory, "merge-base", "--is-ancestor", health.lastObservedLocalTip, target);
		} catch {
			return;
		}
	}
	write(join(controllerDirectory(gitCommonDirectory), "health.json"), {
		status: stable ? "fallback" : "current",
		at: Date.now(),
	});
}

/** 引导命令仅在收到父进程明确放行后开始。直接入口及已核验的旧副本沿用原参数。 */
export async function startTrainCommand(main, label) {
	try {
		if (process.argv[2] === "--train-bootstrap") {
			if (!process.send) throw new Error("缺少列车引导通道");
			process.argv.splice(2, 1);
			await new Promise((ready, reject) => {
				const disconnected = () => reject(new Error("列车引导进程已退出"));
				process.once("disconnect", disconnected);
				process.once("message", (message) => {
					process.off("disconnect", disconnected);
					process.disconnect();
					if (message === "start") ready();
					else reject(new Error("未收到列车启动确认"));
				});
				process.send("loaded");
			});
		}
		await main();
	} catch (error) {
		process.stderr.write(`[${label}] 失败：${error instanceof Error ? error.message : String(error)}\n`);
		process.exitCode = 1;
	}
}

/** 只有就绪前的异常退出才复核能否加载。若能加载或无法确认，保留原退出，不能重试。 */
export function verifiedFallback(root, mode, common) {
	if (
		!common ||
		probe(root, ["--import", "tsx", "--import", pathToFileURL(join(root, "scripts", entries[mode])).href])
	)
		return null;
	const dir = controllerDirectory(common);
	const latest = read(join(dir, "verified.json"));
	let fallback = null;
	try {
		if (
			latest?.version === 1 &&
			latest.runtime === runtime &&
			digest.test(latest.digest) &&
			commitId.test(latest.source) &&
			commitId.test(latest.target) &&
			mainControllerGitDirectory(root) === common &&
			enabled(root) &&
			git(root, "merge-base", "--is-ancestor", latest.source, "HEAD") === ""
		) {
			const path = join(dir, latest.digest);
			const script = join(path, `verified-${mode}.mjs`);
			if (
				fingerprint(path) === latest.digest &&
				compatibleTrainController(root, script) &&
				probe(root, ["--import", pathToFileURL(script).href])
			)
				fallback = script;
		}
	} catch {
		// 缺证、旧版损坏或主线改写都不能执行该副本。
	}
	if (!fallback) throw new Error("列车执行器无法加载且没有兼容的已验证版本。保留上次绿灯以来的积压，等待集中补验。");
	process.stderr.write(`[train] 使用已验证列车执行器 ${latest.source}，允许外围诊断缺失。测试仍针对当前候选。\n`);
	return fallback;
}
