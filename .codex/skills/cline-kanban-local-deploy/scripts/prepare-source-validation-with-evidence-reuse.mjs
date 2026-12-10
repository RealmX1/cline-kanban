#!/usr/bin/env node
// 源码验证只复用已证明的覆盖；本次产物、ABI 和运行实例仍由部署流程核验。
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import {
	chmod,
	copyFile,
	link,
	lstat,
	mkdir,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	stat,
	unlink,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { uptime } from "node:os";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const REPORT_FILENAME = "source-validation-evidence-reuse-report.json";
const MAXIMUM_METADATA_BYTES = 4 * 1024 * 1024;
const MAXIMUM_EVIDENCE_BYTES = 256 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const OBJECT_ID_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const sourceValidationPreparerContents = await readFile(new URL(import.meta.url));
const evidenceVerificationStatistics = {
	discoveryDirectoriesRead: 0,
	metadataFilesRead: 0,
	hashedFiles: 0,
	evidenceBytesHashed: 0,
};
const hashedFiles = new Map();
const evidenceSnapshots = new Map();
const evidenceDiscoveryIssues = [];
let sourceValidationOutputDirectory;
let readOnlyRecoveryObservation = false;
let stopped = false;
let activeChild;

for (const signal of ["SIGINT", "SIGTERM"]) {
	process.on(signal, () => {
		if (readOnlyRecoveryObservation) process.exit(signal === "SIGTERM" ? 143 : 130);
		stopped = true;
		if (activeChild?.pid) {
			try {
				const supervising = process.argv[2] === "--supervise-source-validation-check";
				process.kill(supervising ? -process.pid : -activeChild.pid, supervising ? "SIGKILL" : signal);
			} catch {
				/* 子进程可能已自然结束。 */
			}
		}
	});
}

function sha256(value) {
	return createHash("sha256").update(value).digest("hex");
}
function isSourceValidationInterruptedExitCode(exitCode) {
	return [130, -2].includes(exitCode);
}

function classifyLocalDeploymentNativeValidationExit(result) {
	const { exitCode } = result;
	if (result.spawnError || exitCode === 126 || exitCode === 127) return "validation_environment_unavailable";
	if (result.interrupted || result.signal || !Number.isInteger(exitCode) || exitCode < 0 ||
		(exitCode >= 129 && exitCode <= 192)) return "interrupted";
	return exitCode === 0 ? "passed" : "failed";
}

function isConclusiveLocalDeploymentNativeValidationAttempt(attempt) {
	return ["passed", "failed"].includes(attempt.status) && classifyLocalDeploymentNativeValidationExit(attempt) === attempt.status;
}

async function retainsLocalDeploymentNativeValidationConclusion(check, originalRecordPath) {
	if (check.sourceFormat !== "local-deployment-native-validation") return true;
	if (!originalRecordPath) return false;
	const native = await readBoundedJsonEvidenceFile(originalRecordPath);
	return native.schemaVersion === 1 && native.status === "completed" &&
		["passed", "failed"].includes(check.status) && classifyLocalDeploymentNativeValidationExit(native) === check.status;
}
function isPathInsideDirectory(root, path) {
	const suffix = relative(root, path);
	return suffix === "" || (!suffix.startsWith("..") && !isAbsolute(suffix));
}
function assert(condition, message) {
	if (!condition) throw new Error(message);
}
function stringArray(value) {
	return (
		Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.length > 0)
	);
}

async function readBoundedJsonEvidenceFile(path) {
	const stat = await lstat(path);
	assert(stat.isFile() && stat.size <= MAXIMUM_METADATA_BYTES, `记录不是普通文件或超过读取预算：${path}`);
	evidenceVerificationStatistics.metadataFilesRead++;
	return JSON.parse(await readFile(path, "utf8"));
}

async function readOptionalJsonEvidenceFile(path) {
	try {
		return await readBoundedJsonEvidenceFile(path);
	} catch (error) {
		if (error.code === "ENOENT") return null;
		throw error;
	}
}

async function resolveProspectiveDirectoryRealpath(path) {
	let ancestor = resolve(path);
	const missingSegments = [];
	for (;;) {
		try {
			return join(await realpath(ancestor), ...missingSegments);
		} catch (error) {
			if (error.code !== "ENOENT" || dirname(ancestor) === ancestor) throw error;
			missingSegments.unshift(basename(ancestor));
			ancestor = dirname(ancestor);
		}
	}
}

async function writeJsonFileDurablyWhenChanged(path, value) {
	const serialized = `${JSON.stringify(value, null, 2)}\n`;
	try {
		if ((await readFile(path, "utf8")) === serialized) return;
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const temporaryPath = `${path}.${process.pid}.${randomUUID()}.writing`;
	const file = await open(temporaryPath, "wx", 0o600);
	try {
		await file.writeFile(serialized);
		await file.sync();
	} finally {
		await file.close();
	}
	await rename(temporaryPath, path);
	const directory = await open(dirname(path), "r");
	try {
		await directory.sync();
	} finally {
		await directory.close();
	}
}

async function computeEvidenceFileSha256Once(path) {
	const resolved = await realpath(path);
	if (hashedFiles.has(resolved)) return hashedFiles.get(resolved);
	const stat = await lstat(path);
	assert(stat.isFile(), `证据必须是普通文件：${path}`);
	assert(
		evidenceVerificationStatistics.evidenceBytesHashed + stat.size <= MAXIMUM_EVIDENCE_BYTES,
		"证据摘要预算已用完，保留待补证状态",
	);
	evidenceVerificationStatistics.evidenceBytesHashed += stat.size;
	evidenceVerificationStatistics.hashedFiles++;
	const digest = createHash("sha256");
	for await (const chunk of createReadStream(path)) digest.update(chunk);
	const value = digest.digest("hex");
	hashedFiles.set(resolved, value);
	return value;
}

function runReadOnlyGitCommand(sourceCheckoutPath, arguments_) {
	const result = spawnSync(
		"git",
		["--no-optional-locks", "-c", "core.hooksPath=/dev/null", "-C", sourceCheckoutPath, ...arguments_],
		{
			encoding: "utf8",
			maxBuffer: 32 * 1024 * 1024,
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
		},
	);
	assert(result.status === 0, `只读 Git 查询失败：${result.stderr || result.error || arguments_[0]}`);
	return result.stdout;
}

async function captureVerifiedCandidateSourceSnapshot(sourceCheckoutPath, commit) {
	assert(
		!runReadOnlyGitCommand(sourceCheckoutPath, ["status", "--porcelain=v1", "--untracked-files=all"]).trim(),
		"候选工作目录包含 WIP；请使用固定提交的隔离候选，不改动原 WIP",
	);
	const treeOid = runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", `${commit}^{tree}`]).trim();
	assert(
		runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", "HEAD^{tree}"]).trim() === treeOid,
		"候选工作目录与固定提交树不同",
	);
	const entries = runReadOnlyGitCommand(sourceCheckoutPath, ["ls-tree", "-r", "-z", "--full-tree", commit])
		.split("\0")
		.filter(Boolean)
		.sort((left, right) =>
			Buffer.compare(
				Buffer.from(left.slice(left.indexOf("\t") + 1)),
				Buffer.from(right.slice(right.indexOf("\t") + 1)),
			),
		);
	const manifest = createHash("sha256");
	function encodeLength(length) {
		const buffer = Buffer.alloc(8);
		buffer.writeBigUInt64BE(BigInt(length));
		return buffer;
	}
	for (const entry of entries) {
		const [header, ...pathSegments] = entry.split("\t");
		const [mode, type, objectId] = header.split(" ");
		const path = join(sourceCheckoutPath, pathSegments.join("\t"));
		assert(type === "blob", "候选包含无法自动核对的 submodule，保留待补证状态");
		const stat = await lstat(path);
		assert(
			(mode === "120000" && stat.isSymbolicLink()) || (mode !== "120000" && stat.isFile()),
			`候选文件类型改变：${path}`,
		);
		const contents = mode === "120000" ? Buffer.from(await readlink(path)) : await readFile(path);
		const encodedPath = Buffer.from(pathSegments.join("\t"));
		manifest.update("P").update(encodeLength(encodedPath.length)).update(encodedPath);
		if (mode === "120000") manifest.update("L");
		else manifest.update("F").update(stat.mode & 0o111 ? "X" : "-");
		manifest.update(encodeLength(contents.length)).update(contents);
		const observedId = createHash(objectId.length === 40 ? "sha1" : "sha256")
			.update(`blob ${contents.length}\0`)
			.update(contents)
			.digest("hex");
		assert(
			observedId === objectId && (mode === "120000" || Boolean(stat.mode & 0o111) === (mode === "100755")),
			`候选文件内容或权限改变：${path}`,
		);
	}
	return { treeOid, contentManifestSha256: manifest.digest("hex") };
}

// Python 原生产方的指纹使用 ensure_ascii 与默认分隔符；不能换成另一种 JSON 序列化后声称相等。
function serializePythonCompatibleCommandFingerprintJson(value) {
	if (Array.isArray(value)) return `[${value.map(serializePythonCompatibleCommandFingerprintJson).join(", ")}]`;
	if (value && typeof value === "object")
		return `{${Object.keys(value)
			.sort()
			.map(
				(key) =>
					`${serializePythonCompatibleCommandFingerprintJson(key)}: ${serializePythonCompatibleCommandFingerprintJson(value[key])}`,
			)
			.join(", ")}}`;
	return JSON.stringify(value).replace(
		/[\u007f-\uffff]/g,
		(character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
	);
}

function normalizeBoundNpmCommand(argv) {
	try {
		const selectedNpmCli = realpathSync(join(dirname(process.execPath), "npm"));
		if (isAbsolute(argv[0]) && basename(argv[0]) === "npm" && realpathSync(argv[0]) === selectedNpmCli)
			return ["npm", ...argv.slice(1)];
		if (
			isAbsolute(argv[0]) && realpathSync(argv[0]) === realpathSync(process.execPath) &&
			isAbsolute(argv[1] || "") && realpathSync(argv[1]) === selectedNpmCli
		)
			return ["npm", ...argv.slice(2)];
	} catch {
		// 缺失的历史可执行文件不能被当作当前 npm。
	}
	return argv;
}

function unwrapRvfBoundNpmCommandWithEquivalentPath(argv) {
	const [envExecutable, validationPathAssignment, ...wrappedCommand] = argv;
	if (
		envExecutable === "/usr/bin/env" &&
		validationPathAssignment === `PATH=${currentSourceValidationProcessEnvironment().PATH}` &&
		isAbsolute(wrappedCommand[0] || "") &&
		normalizeBoundNpmCommand(wrappedCommand)[0] === "npm"
	)
		return wrappedCommand;
	return argv;
}

function normalizeEquivalentFullValidationNpmCommand(normalizedCommand) {
	if (normalizedCommand[0] !== "npm" || normalizedCommand[1] !== "run") return normalizedCommand;
	const script = normalizedCommand[2];
	const rest = normalizedCommand.slice(3);
	const passthrough = rest[0] === "--" ? rest.slice(1) : rest;
	if (script === "check:full") return ["npm", "run", "check", ...rest];
	if (script === "web:test:full") return ["npm", "run", "web:test", ...rest];
	if (script === "test:full") {
		const hasProjectFlag = passthrough.some(
			(token) => token === "--project" || token === "-p" || token.startsWith("--project=") || token.startsWith("-p="),
		);
		if (hasProjectFlag) return ["npm", "run", "test:guarded", "--", ...passthrough];
		return ["npm", "run", "test", ...rest];
	}
	return normalizedCommand;
}

function isIgnorableFullSuiteOptInEnvironmentAssignment(assignment) {
	return /^KANBAN_ALLOW_FULL_TEST_SUITE=(?:1|true|yes)$/i.test(assignment);
}

function createSourceValidationCommandIdentityKey(argv, sourceCheckoutPath) {
	assert(stringArray(argv), "命令必须是非空 argv 数组");
	const command = [...argv];
	const validationEnvironmentIdentity = [];
	if (basename(command[0]) === "env") {
		command.shift();
		while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(command[0] || "")) {
			const assignment = command.shift();
			if (!isIgnorableFullSuiteOptInEnvironmentAssignment(assignment)) {
				validationEnvironmentIdentity.push(assignment);
			}
		}
	}
	const normalizedCommand = normalizeEquivalentFullValidationNpmCommand(normalizeBoundNpmCommand(command));
	return JSON.stringify([
		validationEnvironmentIdentity.sort(),
		normalizedCommand.map((argument) =>
			isAbsolute(argument) && isPathInsideDirectory(sourceCheckoutPath, argument)
				? `<source>/${relative(sourceCheckoutPath, argument)}`
				: argument,
		),
	]);
}

async function computeLegacyPythonContentManifestSha256(sourceCheckoutPath) {
	const entries = [];
	for (const path of runReadOnlyGitCommand(sourceCheckoutPath, ["ls-files", "-z"]).split("\0").filter(Boolean)) {
		const absolutePath = join(sourceCheckoutPath, path);
		const stat = await lstat(absolutePath);
		const contents = stat.isSymbolicLink() ? Buffer.from(await readlink(absolutePath)) : await readFile(absolutePath);
		entries.push([path, sha256(contents), stat.mode]);
	}
	return sha256(serializePythonCompatibleCommandFingerprintJson(entries));
}

async function computeSourceValidationCommandEnvironmentFingerprint(argv, cwd) {
	const scripts = {};
	for (const argument of argv.slice(1)) {
		if (/\.(?:py|sh|bash|js|mjs|cjs)$/.test(argument)) {
			const script = resolve(cwd, argument);
			try {
				scripts[script] = await computeEvidenceFileSha256Once(script);
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
		}
	}
	let executable = null;
	try {
		executable = isAbsolute(argv[0])
			? await realpath(argv[0])
			: await realpath(
					spawnSync("which", [argv[0]], {
						encoding: "utf8",
						env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH || ""}` },
					}).stdout.trim(),
				);
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	return sha256(
		serializePythonCompatibleCommandFingerprintJson({
			argv,
			executable,
			executableSha256: executable ? await computeEvidenceFileSha256Once(executable) : null,
			scriptSha256: scripts,
		}),
	);
}

function currentSourceValidationProcessEnvironment() {
	return Object.fromEntries(
		Object.entries({ ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH || ""}` }).filter(
			([key]) =>
				!key.startsWith("GIT_") &&
				!key.startsWith("BASE_BRANCH_SYNC_") &&
				!key.startsWith("RVF_INDEPENDENT_") &&
				![
					"_",
					"SHLVL",
					"PWD",
					"OLDPWD",
					"__PYVENV_LAUNCHER__",
					"KANBAN_ALLOW_FULL_TEST_SUITE",
					"KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID",
				].includes(key),
		),
	);
}

function probePythonRuntimeIdentity(executable) {
	const result = spawnSync(
		executable,
		[
			"-c",
			"import json,pathlib,platform,sys;print(json.dumps({'pythonExecutable':str(pathlib.Path(sys.executable).resolve()),'pythonVersion':sys.version,'platform':platform.platform()}))",
		],
		{ encoding: "utf8", env: currentSourceValidationProcessEnvironment(), timeout: 10_000 },
	);
	if (result.status !== 0) return null;
	try {
		return JSON.parse(result.stdout);
	} catch {
		return null;
	}
}

async function currentBaseBranchSyncPythonIdentities() {
	const identities = [];
	const executables = new Set();
	for (const name of ["python3", "python"]) {
		const result = spawnSync("which", [name], {
			encoding: "utf8",
			env: currentSourceValidationProcessEnvironment(),
		});
		if (result.status !== 0 || !result.stdout.trim()) continue;
		try {
			executables.add(await realpath(result.stdout.trim()));
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	for (const executable of executables) {
		const identity = probePythonRuntimeIdentity(executable);
		if (identity?.pythonExecutable && identity.pythonVersion) identities.push(identity);
	}
	return identities;
}

async function isStandardRecordEnvironmentCompatible(record, state, current) {
	const preflight = state.environmentPreflight;
	if (!preflight || !["READY", "NOT_APPLICABLE"].includes(preflight.status)) return false;
	const nodeIdentity = {
		runtime: preflight.runtime,
		requirement: preflight.runtimeRequirement?.[0],
		dependencies: preflight.dependencies,
		nativeModules: (preflight.nativeModules || []).map(({ name, loaded }) => ({ name, loaded })),
	};
	if (sha256(serializePythonCompatibleCommandFingerprintJson(nodeIdentity)) !== preflight.environmentFingerprintSha256)
		return false;
	const environment = currentSourceValidationProcessEnvironment();
	// 兼容上游 base-branch-sync 进程已导出 KANBAN_ALLOW_FULL_TEST_SUITE 的情况：该开关仅影响护栏放行，不改变测试语义。
	const candidateEnvironments = [
		environment,
		{ ...environment, KANBAN_ALLOW_FULL_TEST_SUITE: "1" },
		{ ...environment, KANBAN_ALLOW_FULL_TEST_SUITE: "true" },
		{ ...environment, KANBAN_ALLOW_FULL_TEST_SUITE: "yes" },
	];
	const currentFingerprints = (await currentBaseBranchSyncPythonIdentities()).flatMap((python) =>
		candidateEnvironments.map((candidateEnvironment) =>
			sha256(
				serializePythonCompatibleCommandFingerprintJson({
					node: preflight.environmentFingerprintSha256,
					pythonExecutable: python.pythonExecutable,
					pythonVersion: python.pythonVersion,
					environment: candidateEnvironment,
				}),
			),
		),
	);
	if (!currentFingerprints.includes(record.environmentFingerprintSha256)) return false;
	if (preflight.status === "NOT_APPLICABLE") return Object.keys(current.lockfiles).length === 0;
	if (
		!preflight.runtime?.executable ||
		(await realpath(preflight.runtime.executable)) !== current.nodeExecutable ||
		preflight.runtime.version !== current.nodeVersion ||
		preflight.runtime.modulesAbi !== current.nodeModulesAbi ||
		!preflight.nativeModules?.every((module) => module.loaded)
	)
		return false;
	return (
		preflight.dependencies?.lockfileSha256 === current.lockfiles["."] &&
		(preflight.dependencies?.installedLockfileSha256 || null) === (current.installedDependencyMetadata["."] || null)
	);
}

const IGNORED_FULL_SUITE_GUARD_ENVIRONMENT_KEYS = new Set([
	"KANBAN_ALLOW_FULL_TEST_SUITE",
	"KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID",
]);

function stripIgnoredFullSuiteGuardEnvironmentKeys(environment) {
	return Object.fromEntries(
		Object.entries(environment).filter(([key]) => !IGNORED_FULL_SUITE_GUARD_ENVIRONMENT_KEYS.has(key)),
	);
}

function isExplicitRecordEnvironmentCompatible(historical, current) {
	if (!historical || typeof historical.environment !== "object" || !historical.environment) return false;
	const { environment: historicalEnvironment, ...historicalIdentity } = historical;
	const { processEnvironmentSha256, ...currentIdentity } = current;
	return (
		sha256(
			serializePythonCompatibleCommandFingerprintJson(stripIgnoredFullSuiteGuardEnvironmentKeys(historicalEnvironment)),
		) === processEnvironmentSha256 &&
		serializePythonCompatibleCommandFingerprintJson(historicalIdentity) ===
			serializePythonCompatibleCommandFingerprintJson(currentIdentity)
	);
}

function isRvfNativeRecordEnvironmentCompatible(validation) {
	const runtime = validation.runtime_environment;
	if (
		!runtime ||
		typeof runtime.python_executable !== "string" ||
		typeof runtime.python !== "string" ||
		typeof runtime.platform !== "string" ||
		!SHA256_PATTERN.test(runtime.environment_sha256)
	)
		return false;
	if (
		sha256(serializePythonCompatibleCommandFingerprintJson({ ...process.env })) !== runtime.environment_sha256
	)
		return false;
	const currentPython = probePythonRuntimeIdentity(runtime.python_executable);
	return (
		currentPython?.pythonExecutable === runtime.python_executable &&
		currentPython.pythonVersion === runtime.python &&
		currentPython.platform === runtime.platform
	);
}

function sourceValidationConclusionTime(check) {
	const value = check.concludedAt || check.startedAt;
	const time = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(time) ? time : null;
}

function selectLatestSourceValidationConclusion(matches) {
	const conclusions = matches.filter((candidate) => ["passed", "failed"].includes(candidate.status));
	let latest = conclusions[0];
	for (const candidate of conclusions.slice(1)) {
		const candidateTime = sourceValidationConclusionTime(candidate);
		const latestTime = sourceValidationConclusionTime(latest);
		if (candidateTime !== null && latestTime !== null && candidateTime !== latestTime) {
			if (candidateTime > latestTime) latest = candidate;
		} else if (candidate.status === "failed") latest = candidate;
	}
	return latest;
}

async function verifyAndSnapshotEvidenceFile(path, expected, bundleDirectory, copyManifest = []) {
	assert(typeof path === "string" && isAbsolute(path) && SHA256_PATTERN.test(expected), "证据路径或摘要缺失");
	const copy = copyManifest.find((entry) => entry.sourcePath === path && entry.sha256 === expected);
	const candidates =
		copy && isPathInsideDirectory(bundleDirectory, resolve(copy.durableCopyPath))
			? [copy.durableCopyPath, path]
			: [path];
	let lastError;
	for (const candidate of candidates) {
		try {
			assert((await computeEvidenceFileSha256Once(candidate)) === expected, `证据摘要不匹配：${candidate}`);
			if (readOnlyRecoveryObservation) return candidate;
			const snapshotPath = join(sourceValidationOutputDirectory, "consumed-source-validation-evidence", expected);
			if (!evidenceSnapshots.has(expected)) {
				await mkdir(dirname(snapshotPath), { recursive: true });
				try {
					await copyFile(candidate, snapshotPath, 1);
				} catch (error) {
					if (error.code !== "EEXIST") throw error;
					const existingDigest = await computeEvidenceFileSha256Once(snapshotPath);
					if (existingDigest !== expected) {
						await rename(snapshotPath, `${snapshotPath}.rejected-${existingDigest}`);
						await copyFile(candidate, snapshotPath, 1);
						hashedFiles.delete(await realpath(snapshotPath));
						assert(
							(await computeEvidenceFileSha256Once(snapshotPath)) === expected,
							"从绑定原件恢复证据副本失败",
						);
					}
				}
				const snapshotFile = await open(snapshotPath, "r");
				await chmod(snapshotPath, 0o600);
				assert((await computeEvidenceFileSha256Once(snapshotPath)) === expected, "保存后的证据副本与原件摘要不同");
				try {
					await snapshotFile.sync();
				} finally {
					await snapshotFile.close();
				}
				const snapshotDirectory = await open(dirname(snapshotPath), "r");
				try {
					await snapshotDirectory.sync();
				} finally {
					await snapshotDirectory.close();
				}
				evidenceSnapshots.set(expected, { sourcePath: path, snapshotPath, sha256: expected });
			}
			return snapshotPath;
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError;
}

function parseStaticPythonStringArray(text) {
	const values = [];
	let remainder = text.trim();
	while (remainder.length) {
		const match = /^'((?:\\.|[^'\\])*)'\s*(?:,\s*|$)/.exec(remainder);
		assert(match && !/\\(?![\\'"nrt])/.test(match[1]), "旧 runner 包含不支持的动态参数，不能按阶段名推断覆盖");
		values.push(
			match[1].replace(/\\([\\'"nrt])/g, (_, escaped) => ({ n: "\n", r: "\r", t: "\t" })[escaped] ?? escaped),
		);
		remainder = remainder.slice(match[0].length);
	}
	return values;
}

function extractStaticallyBoundLegacyNpmCommands(runner, phase) {
	assert(/^[a-z-]+$/.test(phase), "旧验证阶段名不合法");
	const block = new RegExp(`(?:if|elif) mode == '${phase}':([\\s\\S]*?)(?=\\nelif |\\nelse:|$)`).exec(runner)?.[1];
	assert(block, "旧 runner 没有可静态识别的阶段");
	if (/environment\[/.test(block)) return [];
	const calls = [...block.matchAll(/execute\(npm\+\[([^\]]*)\](\+files)?\)/g)];
	assert(calls.length > 0, "旧 runner 的实际命令无法静态还原");
	return calls.map((call) => [
		"npm",
		...parseStaticPythonStringArray(call[1]),
		...(call[2] ? parseStaticPythonStringArray(/files\s*=\s*\[([^\]]*)\]/.exec(block)?.[1] ?? "") : []),
	]);
}

function serializeCanonicalSharedReceiptJson(value) {
	if (Array.isArray(value)) return `[${value.map(serializeCanonicalSharedReceiptJson).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value)
			.filter(([, entryValue]) => entryValue !== undefined)
			.sort(([left], [right]) => left.localeCompare(right));
		return `{${entries.map(([key, entryValue]) => `${JSON.stringify(key)}:${serializeCanonicalSharedReceiptJson(entryValue)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

const SHARED_RECEIPT_WEB_UI_CONFIG_TRIGGER_FILES = [
	"package.json",
	"package-lock.json",
	"tsconfig.base.json",
	"biome.json",
	"scripts/run-resource-gated-command.ts",
	"test/utilities/host-test-resource-concurrency-gate.ts",
	"test/output-mode/test-output-mode.ts",
	"test/output-mode/vitest-compact-reporter.ts",
	"web-ui/package.json",
	"web-ui/package-lock.json",
	"web-ui/tsconfig.json",
	"web-ui/vite.config.ts",
	"web-ui/vitest.config.ts",
	"web-ui/vitest.setup.ts",
	"web-ui/scripts/run-web-test.mjs",
];

const SHARED_RECEIPT_REGEX_PREFIX_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"typeof",
	"void",
	"delete",
	"in",
	"of",
	"instanceof",
	"new",
	"yield",
	"await",
	"else",
	"do",
]);
const SHARED_RECEIPT_CONTROL_REGEX_PAREN_KEYWORDS = new Set(["if", "while", "for", "with"]);
const SHARED_RECEIPT_CONTROL_BLOCK_PAREN_KEYWORDS = new Set(["if", "while", "for", "with", "switch", "catch"]);
const SHARED_RECEIPT_DIRECT_BLOCK_KEYWORDS = new Set(["else", "try", "finally", "do", "catch", "static"]);
const SHARED_RECEIPT_EXPRESSION_PREFIX_PUNCTUATORS = new Set([
	"(",
	"[",
	",",
	"=",
	"!",
	"?",
	":",
	"&",
	"|",
	"^",
	"~",
	"+",
	"-",
	"*",
	"/",
	"%",
	"<",
	">",
	"=>",
	";",
	"{",
	"${",
	"...",
]);

function createSharedReceiptRegexDivisionContextTracker() {
	let lastTokenKind = "start";
	let lastTokenText = "";
	let lastIdentPrecededByDot = false;
	let lastAsyncWasStatementStart = false;
	let lastClosedParenAllowsRegex = false;
	let lastClosedParenStartsBlock = false;
	let lastClosedBraceAllowsRegex = false;
	let lastColonStartsBlock = false;
	let pendingDeclBlock = false;
	let pendingColonStartsBlock = false;
	const parenStack = [];
	const braceStack = [];
	const templateSavedFrames = [];

	const isCurrentPositionStatementStart = () =>
		lastTokenKind === "start" ||
		(lastTokenKind === "punct" &&
			(lastTokenText === ";" ||
				(lastTokenText === "{" && (braceStack[braceStack.length - 1]?.isStatementBlock ?? true)))) ||
		(lastTokenKind === "close_brace" && lastClosedBraceAllowsRegex) ||
		(lastTokenKind === "close_paren" && lastClosedParenAllowsRegex) ||
		(lastTokenKind === "ident" &&
			!lastIdentPrecededByDot &&
			(lastTokenText === "export" ||
				lastTokenText === "default" ||
				(lastTokenText === "async" && lastAsyncWasStatementStart) ||
				lastTokenText === "else" ||
				lastTokenText === "do"));

	return {
		canStartRegex(sourceText, slashIndex) {
			if (
				slashIndex > 0 &&
				sourceText[slashIndex - 1] === "<" &&
				/^\/(?:>|[A-Za-z_$][A-Za-z0-9_$.:-]*>)/u.test(sourceText.slice(slashIndex))
			) {
				return false;
			}
			if (lastTokenKind === "start") return true;
			if (lastTokenKind === "punct") return SHARED_RECEIPT_EXPRESSION_PREFIX_PUNCTUATORS.has(lastTokenText);
			if (lastTokenKind === "ident") {
				return !lastIdentPrecededByDot && SHARED_RECEIPT_REGEX_PREFIX_KEYWORDS.has(lastTokenText);
			}
			if (lastTokenKind === "close_paren") return lastClosedParenAllowsRegex;
			if (lastTokenKind === "close_brace") return lastClosedBraceAllowsRegex;
			return false;
		},
		onIdentifier(word) {
			const precededByDot = lastTokenKind === "punct" && (lastTokenText === "." || lastTokenText === "?.");
			if (!precededByDot) {
				if (word === "async") {
					lastAsyncWasStatementStart = isCurrentPositionStatementStart();
				} else if (word === "function" || word === "class") {
					pendingDeclBlock = isCurrentPositionStatementStart();
					lastAsyncWasStatementStart = false;
				} else {
					lastAsyncWasStatementStart = false;
					if (word === "case") {
						pendingColonStartsBlock = true;
					} else if (
						word === "default" &&
						!(lastTokenKind === "ident" && !lastIdentPrecededByDot && lastTokenText === "export")
					) {
						pendingColonStartsBlock = true;
					}
				}
			} else {
				lastAsyncWasStatementStart = false;
			}
			lastIdentPrecededByDot = precededByDot;
			lastTokenKind = "ident";
			lastTokenText = word;
		},
		onLiteral() {
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			pendingDeclBlock = false;
			lastTokenKind = "literal";
			lastTokenText = "";
		},
		onPunctuator(punct) {
			if (punct === ":") {
				lastColonStartsBlock = pendingColonStartsBlock;
				pendingColonStartsBlock = false;
			} else if (punct === ";" || punct === "?") {
				pendingColonStartsBlock = false;
				lastColonStartsBlock = false;
				pendingDeclBlock = false;
			} else if (punct === "=" || punct === "=>") {
				pendingDeclBlock = false;
			}
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "punct";
			lastTokenText = punct;
		},
		onOpenParen() {
			const isControlRegex =
				lastTokenKind === "ident" &&
				!lastIdentPrecededByDot &&
				SHARED_RECEIPT_CONTROL_REGEX_PAREN_KEYWORDS.has(lastTokenText);
			const isControlBlock =
				(lastTokenKind === "ident" &&
					!lastIdentPrecededByDot &&
					SHARED_RECEIPT_CONTROL_BLOCK_PAREN_KEYWORDS.has(lastTokenText)) ||
				pendingDeclBlock;
			pendingDeclBlock = false;
			lastAsyncWasStatementStart = false;
			parenStack.push({ allowsRegexAfterClose: isControlRegex, startsBlockAfterClose: isControlBlock });
			lastIdentPrecededByDot = false;
			lastTokenKind = "punct";
			lastTokenText = "(";
		},
		onCloseParen() {
			const top = parenStack.pop();
			lastClosedParenAllowsRegex = top?.allowsRegexAfterClose ?? false;
			lastClosedParenStartsBlock = top?.startsBlockAfterClose ?? false;
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "close_paren";
			lastTokenText = ")";
		},
		onOpenBrace() {
			let isStatementBlock = false;
			if (pendingDeclBlock) {
				isStatementBlock = true;
				pendingDeclBlock = false;
			} else if (lastTokenKind === "start") {
				isStatementBlock = true;
			} else if (lastTokenKind === "punct") {
				if (lastTokenText === ";" || lastTokenText === "=>") {
					isStatementBlock = true;
				} else if (lastTokenText === ":") {
					isStatementBlock = lastColonStartsBlock;
				} else if (lastTokenText === "{") {
					isStatementBlock = braceStack[braceStack.length - 1]?.isStatementBlock ?? true;
				} else {
					isStatementBlock = false;
				}
			} else if (lastTokenKind === "close_brace") {
				isStatementBlock = lastClosedBraceAllowsRegex;
			} else if (lastTokenKind === "close_paren") {
				isStatementBlock = lastClosedParenStartsBlock;
			} else if (lastTokenKind === "ident") {
				isStatementBlock = !lastIdentPrecededByDot && SHARED_RECEIPT_DIRECT_BLOCK_KEYWORDS.has(lastTokenText);
			}
			pendingColonStartsBlock = false;
			lastColonStartsBlock = false;
			lastAsyncWasStatementStart = false;
			braceStack.push({ isStatementBlock });
			lastIdentPrecededByDot = false;
			lastTokenKind = "punct";
			lastTokenText = "{";
		},
		onCloseBrace() {
			const top = braceStack.pop();
			lastClosedBraceAllowsRegex = top?.isStatementBlock ?? false;
			pendingDeclBlock = false;
			pendingColonStartsBlock = false;
			lastColonStartsBlock = false;
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "close_brace";
			lastTokenText = "}";
		},
		onCloseBracket() {
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "close_bracket";
			lastTokenText = "]";
		},
		onTemplateInterpolationOpen() {
			templateSavedFrames.push({
				parenLen: parenStack.length,
				braceLen: braceStack.length,
				pendingDeclBlock,
				pendingColonStartsBlock,
				lastAsyncWasStatementStart,
			});
			pendingDeclBlock = false;
			pendingColonStartsBlock = false;
			lastColonStartsBlock = false;
			lastIdentPrecededByDot = false;
			lastAsyncWasStatementStart = false;
			lastTokenKind = "punct";
			lastTokenText = "${";
		},
		onTemplateInterpolationClose() {
			const saved = templateSavedFrames.pop();
			if (saved) {
				parenStack.length = Math.min(parenStack.length, saved.parenLen);
				braceStack.length = Math.min(braceStack.length, saved.braceLen);
				pendingDeclBlock = saved.pendingDeclBlock;
				pendingColonStartsBlock = saved.pendingColonStartsBlock;
				lastAsyncWasStatementStart = saved.lastAsyncWasStatementStart;
			}
		},
	};
}

function scanSharedReceiptRegexLiteralEndIndex(sourceText, slashIndex) {
	const length = sourceText.length;
	let cur = slashIndex + 1;
	let inCharClass = false;
	while (cur < length) {
		const c = sourceText[cur];
		if (c === "\n" || c === "\r") return -1;
		if (c === "\\" && cur + 1 < length) {
			cur += 2;
			continue;
		}
		if (c === "[") {
			inCharClass = true;
			cur += 1;
			continue;
		}
		if (c === "]" && inCharClass) {
			inCharClass = false;
			cur += 1;
			continue;
		}
		if (c === "/" && !inCharClass) {
			cur += 1;
			while (cur < length && /[a-z]/iu.test(sourceText[cur] ?? "")) cur += 1;
			return cur;
		}
		cur += 1;
	}
	return -1;
}

function stripSharedReceiptCommentsPreservingStrings(sourceText) {
	let output = "";
	let index = 0;
	const length = sourceText.length;
	const templateExprBraceDepthStack = [];
	const tracker = createSharedReceiptRegexDivisionContextTracker();

	const copyTemplateTextUntilInterpolationOrClose = () => {
		while (index < length) {
			const cur = sourceText[index];
			if (cur === "\\" && index + 1 < length) {
				output += cur + (sourceText[index + 1] ?? "");
				index += 2;
				continue;
			}
			if (cur === "$" && sourceText[index + 1] === "{") {
				output += "${";
				templateExprBraceDepthStack.push(0);
				tracker.onTemplateInterpolationOpen();
				index += 2;
				return;
			}
			output += cur;
			index += 1;
			if (cur === "`") {
				tracker.onLiteral();
				return;
			}
		}
	};

	while (index < length) {
		const ch = sourceText[index];
		const next = sourceText[index + 1];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			output += ch;
			index += 1;
			while (index < length) {
				const cur = sourceText[index];
				output += cur;
				index += 1;
				if (cur === "\\" && index < length) {
					output += sourceText[index];
					index += 1;
					continue;
				}
				if (cur === quote) break;
			}
			tracker.onLiteral();
			continue;
		}
		if (ch === "`") {
			output += "`";
			index += 1;
			copyTemplateTextUntilInterpolationOrClose();
			continue;
		}
		if (ch === "/" && next === "/") {
			index += 2;
			while (index < length && sourceText[index] !== "\n") index += 1;
			continue;
		}
		if (ch === "/" && next === "*") {
			output += " ";
			index += 2;
			while (index < length && !(sourceText[index] === "*" && sourceText[index + 1] === "/")) {
				if (sourceText[index] === "\n") output += "\n";
				index += 1;
			}
			index += 2;
			continue;
		}
		if (ch === "/" && tracker.canStartRegex(sourceText, index)) {
			const regexEnd = scanSharedReceiptRegexLiteralEndIndex(sourceText, index);
			if (regexEnd > index) {
				output += sourceText.slice(index, regexEnd);
				index = regexEnd;
				tracker.onLiteral();
				continue;
			}
		}
		if (/\s/u.test(ch ?? "")) {
			output += ch;
			index += 1;
			continue;
		}
		if (isSharedReceiptIdentifierChar(ch)) {
			const wordStart = index;
			while (index < length && isSharedReceiptIdentifierChar(sourceText[index])) index += 1;
			const word = sourceText.slice(wordStart, index);
			output += word;
			tracker.onIdentifier(word);
			continue;
		}
		if (ch === "{") {
			if (templateExprBraceDepthStack.length > 0) {
				const topIdx = templateExprBraceDepthStack.length - 1;
				templateExprBraceDepthStack[topIdx] = (templateExprBraceDepthStack[topIdx] ?? 0) + 1;
			}
			tracker.onOpenBrace();
			output += "{";
			index += 1;
			continue;
		}
		if (ch === "}") {
			if (templateExprBraceDepthStack.length > 0) {
				const topIdx = templateExprBraceDepthStack.length - 1;
				const currentDepth = templateExprBraceDepthStack[topIdx] ?? 0;
				if (currentDepth === 0) {
					templateExprBraceDepthStack.pop();
					tracker.onTemplateInterpolationClose();
					output += "}";
					index += 1;
					copyTemplateTextUntilInterpolationOrClose();
					continue;
				}
				templateExprBraceDepthStack[topIdx] = currentDepth - 1;
			}
			tracker.onCloseBrace();
			output += "}";
			index += 1;
			continue;
		}
		if (ch === "(") {
			tracker.onOpenParen();
			output += "(";
			index += 1;
			continue;
		}
		if (ch === ")") {
			tracker.onCloseParen();
			output += ")";
			index += 1;
			continue;
		}
		if (ch === "]") {
			tracker.onCloseBracket();
			output += "]";
			index += 1;
			continue;
		}
		if (ch === "." && next === "." && sourceText[index + 2] === ".") {
			tracker.onPunctuator("...");
			output += "...";
			index += 3;
			continue;
		}
		if (
			(ch === "=" && next === ">") ||
			(ch === "+" && next === "+") ||
			(ch === "-" && next === "-") ||
			(ch === "?" && next === ".")
		) {
			const two = `${ch}${next}`;
			tracker.onPunctuator(two);
			output += two;
			index += 2;
			continue;
		}
		tracker.onPunctuator(ch ?? "");
		output += ch;
		index += 1;
	}
	return output;
}

function isNamedBindingsAllTypeOnlyForSharedReceipt(bindingsBody) {
	const parts = bindingsBody
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	return parts.length > 0 && parts.every((item) => /^type\s+/u.test(item));
}

function isSharedReceiptIdentifierChar(ch) {
	return ch !== undefined && /[A-Za-z0-9_$]/u.test(ch);
}

function scanSharedReceiptDynamicImportCalls(strippedSource) {
	const specifiers = new Set();
	let hasUnresolvableDynamicImport = false;
	const length = strippedSource.length;
	let index = 0;

	const skipWhitespace = (pos) => {
		let cur = pos;
		while (cur < length && /\s/u.test(strippedSource[cur] ?? "")) cur += 1;
		return cur;
	};

	const readPreviousWord = (pos) => {
		let cur = pos - 1;
		while (cur >= 0 && /\s/u.test(strippedSource[cur] ?? "")) cur -= 1;
		if (cur >= 0 && strippedSource[cur] === ".") return { word: "", precededByDot: true };
		const end = cur + 1;
		while (cur >= 0 && isSharedReceiptIdentifierChar(strippedSource[cur])) cur -= 1;
		return { word: strippedSource.slice(cur + 1, end), precededByDot: false };
	};

	const templateExpressionBraceDepthStack = [];
	const tracker = createSharedReceiptRegexDivisionContextTracker();
	const advanceTemplateTextUntilInterpolationOrClose = () => {
		while (index < length) {
			const cur = strippedSource[index];
			if (cur === "\\" && index + 1 < length) {
				index += 2;
				continue;
			}
			if (cur === "$" && strippedSource[index + 1] === "{") {
				templateExpressionBraceDepthStack.push(0);
				tracker.onTemplateInterpolationOpen();
				index += 2;
				return;
			}
			index += 1;
			if (cur === "`") {
				tracker.onLiteral();
				return;
			}
		}
	};

	while (index < length) {
		const ch = strippedSource[index];
		const next = strippedSource[index + 1];
		if (ch === '"' || ch === "'") {
			const quote = ch;
			index += 1;
			while (index < length) {
				const cur = strippedSource[index];
				index += 1;
				if (cur === "\\" && index < length) {
					index += 1;
					continue;
				}
				if (cur === quote) break;
			}
			tracker.onLiteral();
			continue;
		}
		if (ch === "`") {
			index += 1;
			advanceTemplateTextUntilInterpolationOrClose();
			continue;
		}
		if (ch === "/" && tracker.canStartRegex(strippedSource, index)) {
			const regexEnd = scanSharedReceiptRegexLiteralEndIndex(strippedSource, index);
			if (regexEnd > index) {
				index = regexEnd;
				tracker.onLiteral();
				continue;
			}
		}
		if (/\s/u.test(ch ?? "")) {
			index += 1;
			continue;
		}
		if (ch === "{") {
			if (templateExpressionBraceDepthStack.length > 0) {
				const topIdx = templateExpressionBraceDepthStack.length - 1;
				templateExpressionBraceDepthStack[topIdx] = (templateExpressionBraceDepthStack[topIdx] ?? 0) + 1;
			}
			tracker.onOpenBrace();
			index += 1;
			continue;
		}
		if (ch === "}") {
			if (templateExpressionBraceDepthStack.length > 0) {
				const topIdx = templateExpressionBraceDepthStack.length - 1;
				const currentDepth = templateExpressionBraceDepthStack[topIdx] ?? 0;
				if (currentDepth === 0) {
					templateExpressionBraceDepthStack.pop();
					tracker.onTemplateInterpolationClose();
					index += 1;
					advanceTemplateTextUntilInterpolationOrClose();
					continue;
				}
				templateExpressionBraceDepthStack[topIdx] = currentDepth - 1;
			}
			tracker.onCloseBrace();
			index += 1;
			continue;
		}
		if (ch === "(") {
			tracker.onOpenParen();
			index += 1;
			continue;
		}
		if (ch === ")") {
			tracker.onCloseParen();
			index += 1;
			continue;
		}
		if (ch === "]") {
			tracker.onCloseBracket();
			index += 1;
			continue;
		}
		if (ch === "." && next === "." && strippedSource[index + 2] === ".") {
			tracker.onPunctuator("...");
			index += 3;
			continue;
		}
		if (
			(ch === "=" && next === ">") ||
			(ch === "+" && next === "+") ||
			(ch === "-" && next === "-") ||
			(ch === "?" && next === ".")
		) {
			tracker.onPunctuator(`${ch}${next}`);
			index += 2;
			continue;
		}
		if (!isSharedReceiptIdentifierChar(ch)) {
			tracker.onPunctuator(ch ?? "");
			index += 1;
			continue;
		}
		const wordStart = index;
		while (index < length && isSharedReceiptIdentifierChar(strippedSource[index])) index += 1;
		const word = strippedSource.slice(wordStart, index);
		tracker.onIdentifier(word);

		let isTargetCall = false;
		let callOpenParenIndex = -1;
		let matchedViMethodName = null;
		if (word === "import" || word === "require") {
			const prev = readPreviousWord(wordStart);
			if (!prev.precededByDot && prev.word !== "typeof" && prev.word !== "function") {
				const afterWs = skipWhitespace(index);
				if (strippedSource[afterWs] === "(") {
					isTargetCall = true;
					callOpenParenIndex = afterWs;
				}
			}
		} else if (word === "vi") {
			const prev = readPreviousWord(wordStart);
			if (!prev.precededByDot) {
				const dotPos = skipWhitespace(index);
				if (strippedSource[dotPos] === ".") {
					const methodStart = skipWhitespace(dotPos + 1);
					let methodEnd = methodStart;
					while (methodEnd < length && isSharedReceiptIdentifierChar(strippedSource[methodEnd])) methodEnd += 1;
					const methodName = strippedSource.slice(methodStart, methodEnd);
					if (
						methodName === "mock" ||
						methodName === "doMock" ||
						methodName === "importActual" ||
						methodName === "importMock"
					) {
						let afterMethod = skipWhitespace(methodEnd);
						if (strippedSource[afterMethod] === "<") {
							let depth = 0;
							while (afterMethod < length) {
								const c = strippedSource[afterMethod];
								if (c === '"' || c === "'" || c === "`") {
									const q = c;
									afterMethod += 1;
									while (afterMethod < length) {
										const sc = strippedSource[afterMethod];
										afterMethod += 1;
										if (sc === "\\" && afterMethod < length) {
											afterMethod += 1;
											continue;
										}
										if (sc === q) break;
									}
									continue;
								}
								if (c === "<") depth += 1;
								else if (c === ">") {
									depth -= 1;
									if (depth === 0) {
										afterMethod += 1;
										break;
									}
								}
								afterMethod += 1;
							}
							afterMethod = skipWhitespace(afterMethod);
						}
						if (strippedSource[afterMethod] === "(") {
							isTargetCall = true;
							callOpenParenIndex = afterMethod;
							matchedViMethodName = methodName;
							index = afterMethod;
						}
					}
				}
			}
		}

		if (!isTargetCall || callOpenParenIndex === -1) continue;
		if (matchedViMethodName) {
			tracker.onPunctuator(".");
			tracker.onIdentifier(matchedViMethodName);
		}
		tracker.onOpenParen();

		const argStart = skipWhitespace(callOpenParenIndex + 1);
		const argQuote = strippedSource[argStart];
		if (argQuote === '"' || argQuote === "'" || argQuote === "`") {
			let cur = argStart + 1;
			let rawLiteral = "";
			let hasInterpolationOrComplexEscape = false;
			let closed = false;
			while (cur < length) {
				const c = strippedSource[cur];
				if (c === "\\" && cur + 1 < length) {
					const nextEsc = strippedSource[cur + 1] ?? "";
					if (nextEsc === "x" || nextEsc === "u" || /[0-7]/u.test(nextEsc)) {
						hasInterpolationOrComplexEscape = true;
					}
					rawLiteral += nextEsc;
					cur += 2;
					continue;
				}
				if (argQuote === "`" && c === "$" && strippedSource[cur + 1] === "{") {
					hasInterpolationOrComplexEscape = true;
				}
				if (c === argQuote) {
					closed = true;
					cur += 1;
					break;
				}
				rawLiteral += c;
				cur += 1;
			}
			const afterLiteral = skipWhitespace(cur);
			const isPureFirstArg = closed && (strippedSource[afterLiteral] === ")" || strippedSource[afterLiteral] === ",");
			if (isPureFirstArg && !hasInterpolationOrComplexEscape) {
				if (rawLiteral.startsWith(".")) specifiers.add(rawLiteral);
			} else {
				hasUnresolvableDynamicImport = true;
			}
			tracker.onLiteral();
			index = cur;
		} else {
			hasUnresolvableDynamicImport = true;
			index = callOpenParenIndex + 1;
		}
	}

	return { specifiers: [...specifiers].sort(), hasUnresolvableDynamicImport };
}

function analyzeRelativeImportSpecifiersForSubtreeVerification(sourceText) {
	const stripped = stripSharedReceiptCommentsPreservingStrings(sourceText);
	const specifiers = new Set();
	for (const match of stripped.matchAll(/(?:^|[;\n])\s*import\s+["'](\.[^"'\n]+)["']/gu)) {
		if (match[1]) specifiers.add(match[1]);
	}
	for (const match of stripped.matchAll(
		/(?:^|[;\n])\s*(import|export)\s+([^;'"`]+?)\s+from\s+["'](\.[^"'\n]+)["']/gu,
	)) {
		const clause = (match[2] ?? "").trim();
		const target = match[3];
		if (!target) continue;
		if (/^type(?:\s+\{|\s+\*|\s+[A-Za-z_$])/u.test(clause)) continue;
		const namedOnlyMatch = /^\{\s*([\s\S]*?)\s*\}$/u.exec(clause);
		if (namedOnlyMatch && isNamedBindingsAllTypeOnlyForSharedReceipt(namedOnlyMatch[1] ?? "")) continue;
		specifiers.add(target);
	}
	const dynamicScan = scanSharedReceiptDynamicImportCalls(stripped);
	for (const spec of dynamicScan.specifiers) specifiers.add(spec);
	return {
		specifiers: [...specifiers].sort(),
		hasUnresolvableDynamicImport: dynamicScan.hasUnresolvableDynamicImport,
	};
}

async function resolveSubtreeExternalImportTarget(sourceCheckoutPath, fromRepoRelativePath, specifier) {
	if (!specifier.startsWith(".")) return null;
	const baseDirectory = dirname(join(sourceCheckoutPath, fromRepoRelativePath));
	const strippedJs = specifier.replace(/\.[cm]?js$/u, "");
	const candidates = [
		resolve(baseDirectory, specifier),
		resolve(baseDirectory, `${strippedJs}.ts`),
		resolve(baseDirectory, `${strippedJs}.tsx`),
		resolve(baseDirectory, `${strippedJs}.mts`),
		resolve(baseDirectory, `${strippedJs}.js`),
		resolve(baseDirectory, `${strippedJs}.mjs`),
		resolve(baseDirectory, strippedJs, "index.ts"),
		resolve(baseDirectory, strippedJs, "index.tsx"),
		resolve(baseDirectory, strippedJs, "index.js"),
	];
	for (const candidate of candidates) {
		try {
			const info = await stat(candidate);
			if (!info.isFile()) continue;
			const rel = relative(sourceCheckoutPath, candidate).replaceAll("\\", "/");
			if (!rel.startsWith("..")) return rel;
		} catch {
			// 继续尝试其他扩展名
		}
	}
	return null;
}

async function computeCandidateWebUiSubtreeTargetFingerprint(sourceCheckoutPath, commit) {
	const subtreeTreeOid = runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", "--verify", `${commit}:web-ui`]).trim();
	assert(OBJECT_ID_PATTERN.test(subtreeTreeOid), "无法解析候选 web-ui 子树 OID");

	const directExternalEntries = new Set();
	const vitestConfigPath = join(sourceCheckoutPath, "web-ui", "vitest.config.ts");
	const vitestConfigText = await readFile(vitestConfigPath, "utf8").catch(() => null);
	if (vitestConfigText !== null) {
		const strippedConfig = stripSharedReceiptCommentsPreservingStrings(vitestConfigText);
		for (const match of strippedConfig.matchAll(/resolve\s*\(\s*__dirname\s*,\s*["'](\.\.[^"']+)["']\s*,?\s*\)/gu)) {
			const rawTarget = match[1];
			if (!rawTarget) continue;
			const resolvedRel = normalize(join("web-ui", rawTarget)).split(sep).join("/").replace(/^\.\//u, "");
			if (!resolvedRel.startsWith("..") && !resolvedRel.startsWith("web-ui/")) {
				try {
					if ((await stat(join(sourceCheckoutPath, resolvedRel))).isFile()) {
						directExternalEntries.add(resolvedRel);
					}
				} catch {
					// 忽略不存在的路径映射
				}
			}
		}
	} else {
		const tsconfigPath = join(sourceCheckoutPath, "web-ui", "tsconfig.json");
		const tsconfigText = await readFile(tsconfigPath, "utf8").catch(() => null);
		if (tsconfigText) {
			try {
				const stripped = stripSharedReceiptCommentsPreservingStrings(tsconfigText).replace(/,\s*([}\]])/gu, "$1");
				const parsed = JSON.parse(stripped);
				const pathsRecord = parsed?.compilerOptions?.paths || {};
				for (const targets of Object.values(pathsRecord)) {
					if (!Array.isArray(targets)) continue;
					for (const target of targets) {
						if (typeof target !== "string" || !target.startsWith("../")) continue;
						const resolvedRel = normalize(join("web-ui", target)).split(sep).join("/").replace(/^\.\//u, "");
						if (!resolvedRel.startsWith("..") && !resolvedRel.startsWith("web-ui/")) {
							try {
								if ((await stat(join(sourceCheckoutPath, resolvedRel))).isFile()) {
									directExternalEntries.add(resolvedRel);
								}
							} catch {
								// 忽略不存在的路径映射
							}
						}
					}
				}
			} catch {
				// 解析失败时继续扫描源码相对导入
			}
		}
	}

	// 将共享配置与门禁包装脚本作为遍历起点，确保其传递依赖（如 test/runtime-integration-serial-files.ts）一并纳入子树指纹
	for (const configFile of SHARED_RECEIPT_WEB_UI_CONFIG_TRIGGER_FILES) {
		try {
			if ((await stat(join(sourceCheckoutPath, configFile))).isFile()) {
				directExternalEntries.add(configFile);
			}
		} catch {
			// 不存在的配置文件忽略
		}
	}

	const walkWebUi = async (dirPath) => {
		let entries;
		try {
			entries = await readdir(dirPath, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".git") continue;
			const fullPath = join(dirPath, entry.name);
			if (entry.isDirectory()) {
				await walkWebUi(fullPath);
			} else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name)) {
				const relFromRepo = relative(sourceCheckoutPath, fullPath).replaceAll("\\", "/");
				const text = await readFile(fullPath, "utf8");
				const analysis = analyzeRelativeImportSpecifiersForSubtreeVerification(text);
				assert(!analysis.hasUnresolvableDynamicImport, `检测到无法静态解析的动态导入（${relFromRepo}），停用子树复用`);
				for (const specifier of analysis.specifiers) {
					if (!specifier.startsWith("..")) continue;
					const target = await resolveSubtreeExternalImportTarget(sourceCheckoutPath, relFromRepo, specifier);
					if (target && !target.startsWith("web-ui/")) directExternalEntries.add(target);
				}
			}
		}
	};
	await walkWebUi(join(sourceCheckoutPath, "web-ui"));

	const transitiveExternalFiles = new Set();
	const stack = [...directExternalEntries];
	while (stack.length > 0) {
		const current = stack.pop();
		if (!current || transitiveExternalFiles.has(current)) continue;
		transitiveExternalFiles.add(current);
		if (!/\.[cm]?[jt]sx?$/u.test(current)) continue;
		const fullPath = join(sourceCheckoutPath, current);
		let isFile = false;
		try {
			isFile = (await stat(fullPath)).isFile();
		} catch {
			continue;
		}
		if (!isFile) continue;
		const text = await readFile(fullPath, "utf8");
		const analysis = analyzeRelativeImportSpecifiersForSubtreeVerification(text);
		assert(!analysis.hasUnresolvableDynamicImport, `检测到共享外部依赖含动态导入（${current}），停用子树复用`);
		for (const specifier of analysis.specifiers) {
			const target = await resolveSubtreeExternalImportTarget(sourceCheckoutPath, current, specifier);
			if (target && !target.startsWith("web-ui/") && !transitiveExternalFiles.has(target)) {
				stack.push(target);
			}
		}
	}

	const depEntries = [];
	for (const depPath of [...transitiveExternalFiles].sort()) {
		const fullPath = join(sourceCheckoutPath, depPath);
		const info = await lstat(fullPath);
		const contents = info.isSymbolicLink() ? Buffer.from(await readlink(fullPath)) : await readFile(fullPath);
		depEntries.push({
			path: depPath,
			sha256: sha256(contents),
			executable: !info.isSymbolicLink() && Boolean(info.mode & 0o111),
		});
	}
	const sharedDependencyFilesDigestSha256 = sha256(serializeCanonicalSharedReceiptJson(depEntries));
	const targetFingerprintSha256 = sha256(
		serializeCanonicalSharedReceiptJson({
			subtreeScope: "web-ui-subtree",
			subtreeTreeOid,
			sharedDependencyFilesDigestSha256,
		}),
	);
	return { subtreeTreeOid, sharedDependencyFilesDigestSha256, targetFingerprintSha256 };
}

function doesSharedReceiptArgvMatchSuiteScope(argv, suiteScope) {
	if (!stringArray(argv) || argv.length < 3) return false;
	let argOffset = -1;
	if (basename(argv[0]) === "npm") {
		argOffset = 1;
	} else if (basename(argv[0]) === "node" && /npm(?:-cli)?(?:\.[cm]?js)?$/u.test(basename(argv[1] || ""))) {
		argOffset = 2;
	}
	if (argOffset === -1) return false;
	const rest = argv.slice(argOffset);
	if (suiteScope === "desktop:typecheck" || suiteScope === "desktop:test") {
		if (rest.length !== 4 || rest[0] !== "--prefix" || rest[1] !== "packages/desktop" || rest[2] !== "run") {
			return false;
		}
		return suiteScope === "desktop:typecheck" ? rest[3] === "typecheck" : rest[3] === "test";
	}
	if (rest.length !== 2 || rest[0] !== "run") return false;
	const scriptName = rest[1];
	switch (suiteScope) {
		case "typecheck":
			return scriptName === "typecheck";
		case "web:typecheck":
			return scriptName === "web:typecheck";
		case "lint":
			return scriptName === "lint";
		case "web:test":
			return scriptName === "web:test" || scriptName === "web:test:full";
		case "root-tests":
			return scriptName === "test" || scriptName === "test:full";
		case "check:full":
			return scriptName === "check" || scriptName === "check:full";
		default:
			return false;
	}
}

function mapSharedValidationReceiptSuiteScopeToCommandKeys(suiteScope, sourceCheckoutPath) {
	switch (suiteScope) {
		case "typecheck":
			return [createSourceValidationCommandIdentityKey(["npm", "run", "typecheck"], sourceCheckoutPath)];
		case "web:typecheck":
			return [createSourceValidationCommandIdentityKey(["npm", "run", "web:typecheck"], sourceCheckoutPath)];
		case "lint":
			return [createSourceValidationCommandIdentityKey(["npm", "run", "lint"], sourceCheckoutPath)];
		case "web:test":
			return [createSourceValidationCommandIdentityKey(["npm", "run", "web:test"], sourceCheckoutPath)];
		case "root-tests":
			return [createSourceValidationCommandIdentityKey(["npm", "run", "test"], sourceCheckoutPath)];
		case "check:full":
			return [
				createSourceValidationCommandIdentityKey(["npm", "run", "check"], sourceCheckoutPath),
				createSourceValidationCommandIdentityKey(["npm", "run", "typecheck"], sourceCheckoutPath),
				createSourceValidationCommandIdentityKey(["npm", "run", "lint"], sourceCheckoutPath),
				createSourceValidationCommandIdentityKey(["npm", "run", "test"], sourceCheckoutPath),
			];
		default:
			return [];
	}
}

async function readReferencedSourceValidationChecks(
	sourceCheckoutPath,
	gitCommonDirectory,
	treeOid,
	contentManifestSha256,
	sourceValidationEvidenceFilePaths,
	currentEnvironment,
	visitedDeploymentValidationReports = new Set(),
) {
	const sourceValidationCheckResults = [];
	let legacyPythonContentManifestSha256;
	const addIssue = (path, error) =>
		evidenceDiscoveryIssues.push({ evidencePath: path, reason: String(error.message || error) });
	async function readStandardOperation(statePath, selectedRecordPath) {
		const state = await readBoundedJsonEvidenceFile(statePath);
		assert(resolve(state.gitCommonDirectory || "/") === gitCommonDirectory, "交回回执不属于当前仓库");
		for (const reference of state.validationRecords || []) {
			if (selectedRecordPath && resolve(reference.path) !== selectedRecordPath) continue;
			try {
				assert(
					isPathInsideDirectory(dirname(statePath), resolve(reference.path)),
					"验证原件越出所属 operation",
				);
				const record = await readBoundedJsonEvidenceFile(reference.path);
				if (record.treeOid !== treeOid) continue;
				assert(
					(await computeEvidenceFileSha256Once(reference.path)) === reference.sha256,
					"验证记录摘要不匹配",
				);
				assert(
					record.contentManifestSha256 === contentManifestSha256,
					"验证对应相同 HEAD 下的其他工作目录内容，不能仅凭 tree 复用",
				);
				assert(
					record.kind === "base-branch-sync-current-tree-validation" && record.schemaVersion === 1,
					"验证记录版本不支持",
				);
				assert(
					["taskId", "sessionId", "gitCommonDirectory", "worktree"].every(
						(key) => record[key] === state[key],
					) &&
						record.taskId &&
						record.sessionId,
					"验证归属不匹配",
				);
				assert(
					record.context === "task-tree" &&
						SHA256_PATTERN.test(record.contentManifestSha256) &&
						SHA256_PATTERN.test(record.environmentFingerprintSha256),
					"记录不属于源码树验证或缺少内容与环境身份",
				);
				assert(
					(await computeSourceValidationCommandEnvironmentFingerprint(record.argv, record.worktree)) ===
						record.commandEnvironmentFingerprintSha256,
					"命令或包装脚本指纹不匹配",
				);
				const proofFiles = [];
				for (const stream of ["stdout", "stderr"])
					proofFiles.push(
						await verifyAndSnapshotEvidenceFile(
							record[`${stream}Path`],
							record[`${stream}Sha256`],
							gitCommonDirectory,
						),
					);
				proofFiles.push(
					await verifyAndSnapshotEvidenceFile(reference.path, reference.sha256, gitCommonDirectory),
				);
				const commandRecordPath = join(dirname(reference.path), "command.json");
				const commandRecord = await readOptionalJsonEvidenceFile(commandRecordPath);
				if (commandRecord)
					assert(JSON.stringify(commandRecord.argv) === JSON.stringify(record.argv), "验证与执行原件命令不一致");
				if (record.sourceCommandRecordPath) {
					assert(
						resolve(record.sourceCommandRecordPath) === commandRecordPath &&
							commandRecord?.returncode === record.exitCode &&
							(record.status !== "passed" || commandRecord.completionObservation?.contentStable === true),
						"原执行未证明同一命令、退出结果与稳定候选内容",
					);
					proofFiles.push(
						await verifyAndSnapshotEvidenceFile(
							commandRecordPath,
							record.sourceCommandRecordSha256,
							gitCommonDirectory,
						),
					);
				}
				const key = createSourceValidationCommandIdentityKey(record.argv, record.worktree);
				sourceValidationCheckResults.push({
					commandKeys: [key],
					argv: record.argv,
					coverage: record.coverage,
					taskId: record.taskId,
					evidencePath: reference.path,
					evidenceSha256: reference.sha256,
					proofFiles,
					environmentCompatible: await isStandardRecordEnvironmentCompatible(record, state, currentEnvironment),
					status: commandRecord?.completionObservation?.contentStable === false
						? "unproven"
						: isSourceValidationInterruptedExitCode(record.exitCode)
						? "interrupted"
						: record.status === "passed" && record.exitCode === 0
							? "passed"
							: Number.isInteger(record.exitCode) && record.exitCode !== 0
							? "failed"
							: "unproven",
					sourceFormat: record.kind,
					startedAt: record.startedAtUtc || record.startedAt || commandRecord?.startedAtUtc,
					concludedAt: record.finishedAtUtc || record.completedAtUtc || commandRecord?.finishedAtUtc,
				});
			} catch (error) {
				addIssue(reference.path, error);
			}
		}
	}

	async function readHandbackEvidenceBundle(directory) {
		const bundlePath = join(directory, "final-complete-tree-verification-evidence.json");
			const bundle = await readBoundedJsonEvidenceFile(bundlePath);
			if (bundle?.completeTree === treeOid) {
				assert(bundle.status === "passed", "备用证据包尚未通过最终验证");
				const receipt = await readBoundedJsonEvidenceFile(
					join(directory, "commit-and-base-branch-sync-result.json"),
				);
				assert(
					receipt.taskId === bundle.taskId &&
						receipt.taskHead === bundle.taskCommit &&
						receipt.completeTree === treeOid &&
						receipt.status === "LOCAL_COMMIT_AND_BASE_HANDBACK_COMPLETE",
					"备用证据包与落地回执不一致",
				);
				assert(
					resolve(
						receipt.baseWorktree,
						runReadOnlyGitCommand(receipt.baseWorktree, ["rev-parse", "--git-common-dir"]).trim(),
					) === gitCommonDirectory &&
						runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", `${bundle.taskCommit}^{tree}`]).trim() ===
							treeOid,
					"备用证据包不属于本仓库与候选树",
				);
				const manifest = await readOptionalJsonEvidenceFile(join(directory, "validation-audit-copy-manifest.json"));
				const copies = manifest?.files || [];
				let precommitEnvironmentCompatible = false;
				for (const [phase, proof] of Object.entries(bundle.proofs || {})) {
					try {
						const recordPath = await verifyAndSnapshotEvidenceFile(
							proof.recordPath,
							proof.recordSha256,
							directory,
							copies,
						);
						const record = await readBoundedJsonEvidenceFile(recordPath);
						legacyPythonContentManifestSha256 ??= await computeLegacyPythonContentManifestSha256(sourceCheckoutPath);
						assert(
							proof.tree === treeOid &&
								record.before?.tree === treeOid &&
								record.after?.tree === treeOid &&
								record.before.contentManifestSha256 === proof.contentManifestSha256 &&
								record.after.contentManifestSha256 === proof.contentManifestSha256 &&
								SHA256_PATTERN.test(proof.contentManifestSha256) &&
								[contentManifestSha256, legacyPythonContentManifestSha256].includes(proof.contentManifestSha256),
							"备用验证没有绑定当前完整候选内容",
						);
						assert(
							record.argv?.length === 3 && record.argv[2] === phase && record.phase === phase,
							"备用验证阶段与实际 argv 不匹配",
						);
						const runnerPath = await verifyAndSnapshotEvidenceFile(
							record.argv[1],
							record.runnerSha256,
							directory,
							copies,
						);
						const runner = await readFile(runnerPath, "utf8");
						const nodeDirectory = /node_directory\s*=\s*pathlib.Path\('([^']+)'\)/.exec(runner)?.[1];
						const environmentCompatible =
							nodeDirectory &&
							(await realpath(join(nodeDirectory, "node"))) === currentEnvironment.nodeExecutable &&
							isExplicitRecordEnvironmentCompatible(record.validationEnvironment, currentEnvironment);
						precommitEnvironmentCompatible ||= Boolean(environmentCompatible);
						const commands = extractStaticallyBoundLegacyNpmCommands(runner, phase);
						let originalWrapperUnchanged = false;
						try {
							originalWrapperUnchanged =
								(await computeEvidenceFileSha256Once(record.argv[1])) === record.runnerSha256;
						} catch (error) {
							if (error.code !== "ENOENT") throw error;
						}
						const proofFiles = [recordPath, runnerPath];
						for (const stream of ["stdout", "stderr"])
							proofFiles.push(
								await verifyAndSnapshotEvidenceFile(
									record[`${stream}Path`],
									record[`${stream}Sha256`],
									directory,
									copies,
								),
							);
						sourceValidationCheckResults.push({
							commandKeys: [
								...commands.map((argv) => createSourceValidationCommandIdentityKey(argv, record.cwd)),
								...(originalWrapperUnchanged
									? [createSourceValidationCommandIdentityKey(record.argv, record.cwd)]
									: []),
							],
							argv: record.argv,
							coverage: [phase],
							taskId: bundle.taskId,
							evidencePath: proof.recordPath,
							evidenceSha256: proof.recordSha256,
							proofFiles,
							environmentCompatible: Boolean(environmentCompatible),
							status: isSourceValidationInterruptedExitCode(record.exitCode)
								? "interrupted"
								: record.status === "passed" && record.exitCode === 0
									? "passed"
									: "failed",
							sourceFormat: "final-complete-tree-verification-evidence",
							startedAt: record.startedAt,
							concludedAt: record.finishedAt,
						});
					} catch (error) {
						addIssue(proof.recordPath, error);
					}
				}
				if (bundle.precommit) {
					const precommit = bundle.precommit;
					assert(
						precommit.taskId === bundle.taskId &&
							precommit.commit === bundle.taskCommit &&
							precommit.completeTree === treeOid,
						"提交检查归属不一致",
					);
					const log = await verifyAndSnapshotEvidenceFile(
						precommit.rawLog,
						precommit.rawLogSha256,
						directory,
						copies,
					);
					assert(
						/vitest run --project precommit-safe/.test(await readFile(log, "utf8")),
						"提交检查原件未证明执行 precommit-safe",
					);
					const bundleSha256 = await computeEvidenceFileSha256Once(bundlePath);
					sourceValidationCheckResults.push({
						commandKeys: [
							createSourceValidationCommandIdentityKey(["npm", "run", "test:precommit"], sourceCheckoutPath),
						],
						argv: ["npm", "run", "test:precommit"],
						coverage: ["precommit-safe"],
						taskId: bundle.taskId,
						evidencePath: bundlePath,
						evidenceSha256: bundleSha256,
						proofFiles: [log, await verifyAndSnapshotEvidenceFile(bundlePath, bundleSha256, directory)],
						environmentCompatible: precommitEnvironmentCompatible,
						status: isSourceValidationInterruptedExitCode(precommit.exitCode)
							? "interrupted"
							: precommit.status === "passed" && precommit.exitCode === 0
								? "passed"
								: "failed",
						sourceFormat: "final-committed-full-tree-precommit-validation",
					});
				}
			}
	}

	async function readNativeRvfValidation(runDirectory) {
			const run = await readBoundedJsonEvidenceFile(join(runDirectory, "run.json"));
			assert(run.schema_version === 1 && resolve(run.git_common_directory || "/") === gitCommonDirectory, "RVF 原件版本或仓库不匹配");
			const validation = await readBoundedJsonEvidenceFile(join(runDirectory, "validation.json"));
			if (validation.tested_tree !== treeOid) return;
			assert(
				OBJECT_ID_PATTERN.test(validation.candidate_commit || "") &&
					validation.candidate_commit === run.validated_candidate_commit &&
					runReadOnlyGitCommand(sourceCheckoutPath, [
						"rev-parse",
						`${validation.candidate_commit}^{tree}`,
					]).trim() === treeOid,
				"RVF 原验证没有绑定当前完整树",
			);
			const planPath = join(runDirectory, "execution-plan.json");
			assert(
				(await computeEvidenceFileSha256Once(planPath)) === run.execution_plan_sha256,
				"RVF 冻结执行计划摘要不匹配",
			);
			const executionPlan = await readBoundedJsonEvidenceFile(planPath);
			assert(
				JSON.stringify(validation.commands) === JSON.stringify(executionPlan.validation_commands) &&
					Number.isInteger(validation.completed_commands) &&
					validation.completed_commands >= 0 &&
					validation.completed_commands <= validation.commands.length,
				"RVF 冻结计划或已执行命令计数不一致",
			);
			assert(
				isAbsolute(validation.attempt_directory) &&
					isPathInsideDirectory(runDirectory, validation.attempt_directory),
				"RVF attempt 越出原 run",
			);
			const nativeNode = executionPlan.machine_context?.native_node;
			for (let index = 0; index < validation.commands.length; index++) {
				const directory = join(validation.attempt_directory, `command-${String(index + 1).padStart(3, "0")}`);
				const executionPath = join(directory, "execution.json");
				try {
				const execution = await readOptionalJsonEvidenceFile(executionPath);
				if (!execution) continue;
				const supervision = await readBoundedJsonEvidenceFile(join(directory, "command-supervision.json"));
				assert(
					JSON.stringify(execution.argv) === JSON.stringify(validation.commands[index]) &&
						JSON.stringify(supervision.argv) === JSON.stringify(execution.argv) &&
						Number.isInteger(execution.returncode) &&
						execution.returncode === supervision.returncode,
					"RVF 命令身份不一致",
				);
				assert(
					execution.source_tree_before === treeOid &&
						execution.source_tree_after === treeOid &&
						supervision.status === "completed" &&
						supervision.owned_process_exit_status === "exited" &&
						supervision.command_execution_started === true,
					"RVF 原生命令未证明同树完成与子进程退出",
				);
				const proofFiles = [];
				for (const metadataPath of [join(runDirectory, "run.json"), join(runDirectory, "validation.json"), planPath]) {
					proofFiles.push(await verifyAndSnapshotEvidenceFile(
						metadataPath,
						await computeEvidenceFileSha256Once(metadataPath),
						runDirectory,
					));
				}
				for (const stream of ["stdout", "stderr"])
					proofFiles.push(
						await verifyAndSnapshotEvidenceFile(
							join(directory, `${stream}.txt`),
							supervision[`${stream}_sha256`],
							runDirectory,
						),
					);
				for (const name of ["execution.json", "command-supervision.json"])
					proofFiles.push(
						await verifyAndSnapshotEvidenceFile(
							join(directory, name),
							await computeEvidenceFileSha256Once(join(directory, name)),
							runDirectory,
						),
					);
				const comparableCommandArgv = unwrapRvfBoundNpmCommandWithEquivalentPath(execution.argv);
				const normalizedNpmArgv = normalizeBoundNpmCommand(comparableCommandArgv);
				const externalWrapper = normalizedNpmArgv
					.slice(1)
					.some(
						(argument) =>
							/\.(?:py|sh|bash|js|mjs|cjs)$/.test(argument) &&
							isAbsolute(argument) &&
							!isPathInsideDirectory(execution.cwd, argument),
					);
				const actualNode = nativeNode || (basename(comparableCommandArgv[0]) === "node" ? comparableCommandArgv[0] : null);
				const environmentCompatible =
					!externalWrapper &&
					Boolean(actualNode) &&
					(await realpath(actualNode)) === currentEnvironment.nodeExecutable &&
					isRvfNativeRecordEnvironmentCompatible(validation);
				const validationToolUnavailable =
					execution.returncode === 127 &&
					supervision.returncode === 127 &&
					/^sh: (?:\d+: )?(?:tsc|tsx|vitest|biome): (?:command )?not found\s*$/.test(
						await readFile(join(directory, "stderr.txt"), "utf8"),
					);
				sourceValidationCheckResults.push({
					commandKeys: [createSourceValidationCommandIdentityKey(comparableCommandArgv, execution.cwd)],
					argv: execution.argv,
					coverage: ["rvf-original-validation-command"],
					taskId: executionPlan.machine_context?.task_id || null,
					evidencePath: join(directory, "execution.json"),
					evidenceSha256: await computeEvidenceFileSha256Once(join(directory, "execution.json")),
					proofFiles,
					environmentCompatible: Boolean(environmentCompatible),
					status:
						isSourceValidationInterruptedExitCode(execution.returncode)
							? "interrupted"
							: validationToolUnavailable
							? "validation_environment_unavailable"
							: execution.status === "passed" && execution.returncode === 0 && supervision.returncode === 0
								? "passed"
								: "failed",
					sourceFormat: "rvf-task-snapshot-original-validation",
					originalRunId: run.run_id,
					startedAt: execution.started_at || supervision.started_at,
					concludedAt: execution.finished_at || supervision.finished_at,
					...(validationToolUnavailable
						? { ineligibleReason: "历史 shell 缺少验证工具，未形成源码质量结论；保留原件并补验缺项" }
						: externalWrapper
							? { ineligibleReason: "原记录未冻结仓库外包装脚本，不能假定其内容始终不变" }
							: {}),
				});
				} catch (error) {
					addIssue(executionPath, error);
				}
			}
	}

	async function readPriorDeploymentValidation(reportPath) {
		reportPath = await realpath(reportPath);
		if (visitedDeploymentValidationReports.has(reportPath)) return;
		assert(visitedDeploymentValidationReports.size < 8, "前序验证报告超过有界追溯预算");
		visitedDeploymentValidationReports.add(reportPath);
		const report = await readBoundedJsonEvidenceFile(reportPath);
		const outputDirectory = dirname(reportPath);
		const priorCheckout = join(dirname(outputDirectory), "candidate-source-checkout");
		assert(
			report.kind === "local-deployment-source-validation-evidence-reuse" &&
				report.schemaVersion === 1 && report.sourceCheckoutPath === priorCheckout &&
				report.gitCommonDirectory === gitCommonDirectory,
			"前序报告与私有检出或当前仓库不匹配",
		);
		assert(report.treeOid === treeOid && report.contentManifestSha256 === contentManifestSha256,
			"前序验证的完整源码树不同");
		const environmentCompatible =
			serializePythonCompatibleCommandFingerprintJson(report.validationEnvironmentIdentity) ===
			serializePythonCompatibleCommandFingerprintJson(currentEnvironment);
		const statePath = join(outputDirectory, "source-validation-execution-state.json");
		const state = await readBoundedJsonEvidenceFile(statePath);
		assert(state.schemaVersion === 1 && Array.isArray(state.attempts), "前序验证接续记录格式不合法");
		const reportSha256 = await computeEvidenceFileSha256Once(reportPath);
		const priorContextFingerprint = sha256(JSON.stringify({
			sourceCheckoutPath: priorCheckout,
			gitCommonDirectory,
			treeOid,
			contentManifestSha256,
			validationEnvironmentIdentity: report.validationEnvironmentIdentity,
		}));
		for (const attempt of state.attempts || []) {
			if (!isConclusiveLocalDeploymentNativeValidationAttempt(attempt) ||
				attempt.contextFingerprintSha256 !== priorContextFingerprint) continue;
			try {
				const commandIdentity = createSourceValidationCommandIdentityKey(attempt.argv, priorCheckout);
				assert(attempt.cwd === priorCheckout && commandIdentity === attempt.sourceValidationCommandIdentityKey &&
					attempt.commandEnvironmentFingerprintSha256 ===
						await computeSourceValidationCommandEnvironmentFingerprint(attempt.argv, priorCheckout),
					"前序验证的命令语义或可执行文件不同");
				const attemptDirectory = dirname(attempt.nativeSupervisionPath);
				assert(isPathInsideDirectory(join(outputDirectory, "source-validation-command-originals"), attemptDirectory) &&
					attempt.nativeSupervisionPath === join(attemptDirectory, "native-supervision.json") &&
					attempt.stdoutPath === join(attemptDirectory, "stdout") &&
					attempt.stderrPath === join(attemptDirectory, "stderr"), "前序命令原件越出所属验证目录");
				const native = await readBoundedJsonEvidenceFile(attempt.nativeSupervisionPath);
				assert(native.schemaVersion === 1 && native.status === "completed" && native.interrupted === false &&
					native.launchToken === attempt.launchToken && native.concludedAt === attempt.concludedAt &&
					JSON.stringify(native.argv) === JSON.stringify(attempt.argv) && native.exitCode === attempt.exitCode &&
					classifyLocalDeploymentNativeValidationExit(native) === attempt.status,
					"前序检查缺少匹配的原始退出证据");
				const proofFiles = [];
				const nativeSha256 = await computeEvidenceFileSha256Once(attempt.nativeSupervisionPath);
				for (const [path, digest] of [
					[reportPath, reportSha256],
					[statePath, await computeEvidenceFileSha256Once(statePath)],
					[attempt.nativeSupervisionPath, nativeSha256],
					[attempt.stdoutPath, attempt.stdoutSha256],
					[attempt.stderrPath, attempt.stderrSha256],
				]) proofFiles.push(await verifyAndSnapshotEvidenceFile(path, digest, gitCommonDirectory));
				sourceValidationCheckResults.push({
					commandKeys: [commandIdentity],
					argv: attempt.argv,
					coverage: ["local-deployment-native-validation"],
					evidencePath: attempt.nativeSupervisionPath,
					evidenceSha256: nativeSha256,
					commandWorkingDirectory: attempt.cwd,
					commandEnvironmentFingerprintSha256: attempt.commandEnvironmentFingerprintSha256,
					proofFiles,
					environmentCompatible,
					status: attempt.status,
					sourceFormat: "local-deployment-native-validation",
					concludedAt: attempt.concludedAt,
				});
			} catch (error) {
				addIssue(attempt.nativeSupervisionPath ?? statePath, error);
			}
		}
		const inheritedPaths = new Set();
		for (const imported of state.importedEvidence || []) {
			const check = imported.check;
			if (
				imported.contextFingerprintSha256 !== priorContextFingerprint ||
				!report.sourceValidationEvidenceFilePaths?.includes(check?.boundEvidencePath) ||
				sha256(JSON.stringify(check)) !== imported.checkSha256 ||
				!report.availableSourceValidationChecks?.some(
					(available) => sha256(JSON.stringify(available)) === imported.checkSha256,
				)
			) continue;
			try {
				const snapshots = imported.snapshots || [];
				const retainedCheck = snapshots.find((snapshot) => snapshot.sha256 === check.evidenceSha256);
				const requiredSnapshots = new Set([retainedCheck]);
				for (const proofPath of check.proofFiles || []) {
					requiredSnapshots.add(snapshots.find(
						(snapshot) => snapshot.snapshotPath === proofPath || snapshot.sourcePath === proofPath,
					));
				}
				const proofFiles = [];
				for (const snapshot of requiredSnapshots) {
					assert(
						snapshot &&
							snapshot.snapshotPath === join(outputDirectory, "consumed-source-validation-evidence", snapshot.sha256) &&
							(await realpath(snapshot.snapshotPath)) === snapshot.snapshotPath,
						"前序验证缺少归属于该检查的持久副本",
					);
					proofFiles.push(await verifyAndSnapshotEvidenceFile(
						snapshot.snapshotPath, snapshot.sha256, outputDirectory,
					));
				}
				if (!(await retainsLocalDeploymentNativeValidationConclusion(check, retainedCheck.snapshotPath))) continue;
				let commandKeys = check.commandKeys;
				let commandWorkingDirectory = check.commandWorkingDirectory;
				let commandEnvironmentFingerprintSha256 = check.commandEnvironmentFingerprintSha256;
				if (check.sourceFormat === "base-branch-sync-current-tree-validation") {
					const record = await readBoundedJsonEvidenceFile(retainedCheck.snapshotPath);
					commandWorkingDirectory = record.worktree;
					commandEnvironmentFingerprintSha256 = record.commandEnvironmentFingerprintSha256;
				} else if (check.sourceFormat === "local-deployment-native-validation" && !commandWorkingDirectory) {
					const originalStatePath = resolve(dirname(check.evidencePath), "../../../source-validation-execution-state.json");
					const stateProof = [...requiredSnapshots].find((snapshot) => snapshot.sourcePath === originalStatePath);
					assert(stateProof, "前序验证的持久副本缺少原始命令环境");
					const originalState = await readBoundedJsonEvidenceFile(stateProof.snapshotPath);
					const attempt = originalState.attempts?.find((item) => item.nativeSupervisionPath === check.evidencePath);
					assert(attempt, "前序验证状态缺少绑定的原始命令");
					commandWorkingDirectory = attempt.cwd;
					commandEnvironmentFingerprintSha256 = attempt.commandEnvironmentFingerprintSha256;
				} else if (check.sourceFormat === "final-complete-tree-verification-evidence") {
					const record = await readBoundedJsonEvidenceFile(retainedCheck.snapshotPath);
					const originalWrapperSha256 = await computeEvidenceFileSha256Once(record.argv[1]).catch((error) => {
						if (error.code !== "ENOENT") throw error;
						return null;
					});
					if (originalWrapperSha256 !== record.runnerSha256) {
						const wrapperCommandKey = createSourceValidationCommandIdentityKey(record.argv, record.cwd);
						commandKeys = commandKeys.filter((key) => key !== wrapperCommandKey);
					}
				}
				if (commandWorkingDirectory || commandEnvironmentFingerprintSha256) {
					assert(commandEnvironmentFingerprintSha256 ===
						await computeSourceValidationCommandEnvironmentFingerprint(check.argv, commandWorkingDirectory),
						"前序验证的命令或包装脚本指纹不匹配");
				}
				sourceValidationCheckResults.push({
					...check, commandKeys, proofFiles,
					environmentCompatible: environmentCompatible && check.environmentCompatible,
					commandWorkingDirectory, commandEnvironmentFingerprintSha256,
				});
			} catch (error) {
				addIssue(check.boundEvidencePath, error);
				inheritedPaths.add(check.boundEvidencePath);
			}
		}
		if (inheritedPaths.size)
			sourceValidationCheckResults.push(...await readReferencedSourceValidationChecks(
				sourceCheckoutPath, gitCommonDirectory, treeOid, contentManifestSha256, [...inheritedPaths],
				currentEnvironment, visitedDeploymentValidationReports,
			));
	}

	function computeExpectedSharedReceiptEnvironmentKeySha256(envObj, expectedDependencyScope) {
		const payload = {
			osPlatform: envObj.osPlatform,
			cpuArch: envObj.cpuArch,
			nodeVersion: envObj.nodeVersion,
			nodeModulesAbi: envObj.nodeModulesAbi,
			dependencyScope: expectedDependencyScope,
			rootLockfileSha256: envObj.rootLockfileSha256 ?? null,
			installedRootDependencyMetadataSha256: envObj.installedRootDependencyMetadataSha256 ?? null,
		};
		if (expectedDependencyScope === "web") {
			payload.webLockfileSha256 = envObj.webLockfileSha256 ?? null;
			payload.installedWebDependencyMetadataSha256 = envObj.installedWebDependencyMetadataSha256 ?? null;
		} else if (expectedDependencyScope === "desktop") {
			payload.desktopLockfileSha256 = envObj.desktopLockfileSha256 ?? null;
			payload.installedDesktopDependencyMetadataSha256 = envObj.installedDesktopDependencyMetadataSha256 ?? null;
		}
		return sha256(serializeCanonicalSharedReceiptJson(payload));
	}

	function compareSharedReceiptRecency(left, right) {
		const leftConcluded = Date.parse(left.concludedAtIso || "");
		const rightConcluded = Date.parse(right.concludedAtIso || "");
		const leftTime = Number.isFinite(leftConcluded) ? leftConcluded : 0;
		const rightTime = Number.isFinite(rightConcluded) ? rightConcluded : 0;
		if (leftTime !== rightTime) return leftTime - rightTime;
		const leftFailed = left.status === "failed" || (Number.isInteger(left.exitCode) && left.exitCode !== 0);
		const rightFailed = right.status === "failed" || (Number.isInteger(right.exitCode) && right.exitCode !== 0);
		if (leftFailed !== rightFailed) return leftFailed ? 1 : -1;
		const leftStarted = Date.parse(left.startedAtIso || "");
		const rightStarted = Date.parse(right.startedAtIso || "");
		const leftStartMs = Number.isFinite(leftStarted) ? leftStarted : 0;
		const rightStartMs = Number.isFinite(rightStarted) ? rightStarted : 0;
		if (leftStartMs !== rightStartMs) return leftStartMs - rightStartMs;
		return String(left.receiptId || "").localeCompare(String(right.receiptId || ""));
	}

	async function readSharedValidationReceipt(receiptPath) {
		const resolvedReceiptPath = await realpath(receiptPath);
		const receipt = await readBoundedJsonEvidenceFile(resolvedReceiptPath);
		assert(
			receipt.kind === "cline-kanban-shared-validation-receipt" &&
				receipt.schemaVersion === 1 &&
				typeof receipt.receiptId === "string" &&
				receipt.receiptId.length > 0 &&
				typeof receipt.startedAtIso === "string" &&
				Number.isFinite(Date.parse(receipt.startedAtIso)) &&
				typeof receipt.concludedAtIso === "string" &&
				Number.isFinite(Date.parse(receipt.concludedAtIso)),
			"共享验证收据版本、类型或时间戳不合法",
		);
		assert(
			doesSharedReceiptArgvMatchSuiteScope(receipt.argv, receipt.suiteScope) &&
				receipt.commandIdentityKey ===
					serializeCanonicalSharedReceiptJson(receipt.argv.map((s) => s.trim()).filter(Boolean)),
			"共享验证收据命令 argv 与声明的 suiteScope 不匹配",
		);
		const receiptGitCommonDir = await realpath(receipt.gitCommonDirectory).catch(() =>
			resolve(receipt.gitCommonDirectory || "/"),
		);
		const currentGitCommonDir = await realpath(gitCommonDirectory).catch(() => resolve(gitCommonDirectory));
		assert(receiptGitCommonDir === currentGitCommonDir, "共享验证收据不属于当前仓库");

		const env = receipt.environment;
		assert(env && typeof env === "object", "共享验证收据缺少 environment 声明");
		const expectedDependencyScope =
			receipt.suiteScope === "web:test" || receipt.suiteScope === "web:typecheck"
				? "web"
				: receipt.suiteScope === "desktop:test" || receipt.suiteScope === "desktop:typecheck"
					? "desktop"
					: "root";
		assert(
			SHA256_PATTERN.test(env.environmentKeySha256 || "") &&
				env.dependencyScope === expectedDependencyScope &&
				env.environmentKeySha256 === computeExpectedSharedReceiptEnvironmentKeySha256(env, expectedDependencyScope),
			"共享验证收据 environmentKeySha256 缺失、作用域不匹配或自校验失败",
		);
		assert(
			receipt.subtreeFingerprint &&
				typeof receipt.subtreeFingerprint === "object" &&
				receipt.subtreeFingerprint.subtreeScope === receipt.subtreeScope &&
				SHA256_PATTERN.test(receipt.subtreeFingerprint.targetFingerprintSha256 || ""),
			"共享验证收据 subtreeFingerprint 结构不合法",
		);

		const isWebSuite = expectedDependencyScope === "web";
		const isDesktopSuite = expectedDependencyScope === "desktop";
		const environmentCompatible =
			env.osPlatform === currentEnvironment.platform &&
			env.cpuArch === currentEnvironment.architecture &&
			typeof env.nodeVersion === "string" &&
			env.nodeVersion.replace(/^v/u, "") === currentEnvironment.nodeVersion &&
			env.nodeModulesAbi === currentEnvironment.nodeModulesAbi &&
			(env.rootLockfileSha256 ?? null) === (currentEnvironment.lockfiles["."] ?? null) &&
			(env.installedRootDependencyMetadataSha256 ?? null) ===
				(currentEnvironment.installedDependencyMetadata["."] ?? null) &&
			(!isWebSuite ||
				((env.webLockfileSha256 ?? null) === (currentEnvironment.lockfiles["web-ui"] ?? null) &&
					(env.installedWebDependencyMetadataSha256 ?? null) ===
						(currentEnvironment.installedDependencyMetadata["web-ui"] ?? null))) &&
			(!isDesktopSuite ||
				((env.desktopLockfileSha256 ?? null) === (currentEnvironment.lockfiles["packages/desktop"] ?? null) &&
					(env.installedDesktopDependencyMetadataSha256 ?? null) ===
						(currentEnvironment.installedDependencyMetadata["packages/desktop"] ?? null)));

		if (receipt.subtreeScope === "full-tree") {
			const expectedFullTreeTargetFp = sha256(
				serializeCanonicalSharedReceiptJson({
					subtreeScope: "full-tree",
					treeOid,
					contentManifestSha256,
				}),
			);
			if (receipt.treeOid !== treeOid || receipt.contentManifestSha256 !== contentManifestSha256) return;
			assert(
				receipt.subtreeFingerprint.treeOid === treeOid &&
					receipt.subtreeFingerprint.contentManifestSha256 === contentManifestSha256 &&
					receipt.subtreeFingerprint.targetFingerprintSha256 === expectedFullTreeTargetFp,
				"共享验证收据 full-tree targetFingerprintSha256 自校验失败",
			);
		} else if (receipt.subtreeScope === "web-ui-subtree") {
			assert(receipt.suiteScope === "web:test", "web-ui-subtree 收据仅允许复用 web:test");
			const headCommit = runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", "--verify", "HEAD^{commit}"]).trim();
			const candidateSubtree = await computeCandidateWebUiSubtreeTargetFingerprint(sourceCheckoutPath, headCommit);
			if (
				receipt.subtreeFingerprint.subtreeTreeOid !== candidateSubtree.subtreeTreeOid ||
				receipt.subtreeFingerprint.targetFingerprintSha256 !== candidateSubtree.targetFingerprintSha256
			) {
				return;
			}
		} else {
			return;
		}

		let effectiveStatus =
			receipt.status === "passed" && receipt.exitCode === 0
				? "passed"
				: receipt.status === "failed" || (Number.isInteger(receipt.exitCode) && receipt.exitCode !== 0)
					? "failed"
					: "unproven";

		const receiptDir = dirname(resolvedReceiptPath);
		const receiptSha256 = await computeEvidenceFileSha256Once(resolvedReceiptPath);
		const proofFiles = [await verifyAndSnapshotEvidenceFile(resolvedReceiptPath, receiptSha256, receiptDir)];
		if (effectiveStatus === "passed") {
			assert(
				isPathInsideDirectory(receiptDir, await realpath(receipt.stdoutPath)) &&
					isPathInsideDirectory(receiptDir, await realpath(receipt.stderrPath)),
				"共享验证收据日志路径越出收据目录",
			);
			proofFiles.push(
				await verifyAndSnapshotEvidenceFile(receipt.stdoutPath, receipt.stdoutSha256, receiptDir),
				await verifyAndSnapshotEvidenceFile(receipt.stderrPath, receipt.stderrSha256, receiptDir),
			);
		} else if (effectiveStatus === "failed") {
			// 失败收据即使日志已被删仍必须透传 failed 结论，防止删除失败日志洗白前序旧 passed 报告
			for (const [logPath, logSha] of [
				[receipt.stdoutPath, receipt.stdoutSha256],
				[receipt.stderrPath, receipt.stderrSha256],
			]) {
				try {
					const resolvedLog = await realpath(logPath);
					if (isPathInsideDirectory(receiptDir, resolvedLog)) {
						proofFiles.push(await verifyAndSnapshotEvidenceFile(resolvedLog, logSha, receiptDir));
					}
				} catch {
					// 缺日志不抹除失败结论
				}
			}
		}
		const commandKeys = [
			...new Set([
				...mapSharedValidationReceiptSuiteScopeToCommandKeys(receipt.suiteScope, sourceCheckoutPath),
				...(stringArray(receipt.argv)
					? [createSourceValidationCommandIdentityKey(receipt.argv, sourceCheckoutPath)]
					: []),
			]),
		];
		if (commandKeys.length === 0) return;

		// 同桶防屏蔽检查：严格校验同一 gitCommonDirectory、同一作用域与桶键，
		// 对同桶内损坏的共享收据（例如时间戳或 JSON 损坏）同样按 fail-closed 阻断沿用旧 passed！
		let supersededByNewerFailureReason = null;
		if (effectiveStatus === "passed") {
			const isReceiptBucketDir = SHA256_PATTERN.test(basename(receiptDir));
			const siblingEntries = await readdir(receiptDir, { withFileTypes: true }).catch(() => []);
			let foundCorruptedSibling = false;
			let foundAnyFailedSibling = false;
			for (const sibling of siblingEntries) {
				if ((!sibling.isFile() && !sibling.isSymbolicLink()) || !sibling.name.endsWith(".json")) continue;
				const siblingPath = join(receiptDir, sibling.name);
				if ((await realpath(siblingPath).catch(() => siblingPath)) === resolvedReceiptPath) continue;
				let siblingReceipt;
				try {
					siblingReceipt = await readBoundedJsonEvidenceFile(siblingPath);
				} catch {
					if (isReceiptBucketDir) {
						foundCorruptedSibling = true;
						supersededByNewerFailureReason ??= `同验证桶存在无法解析的损坏收据：${sibling.name}`;
					}
					continue;
				}
				const siblingGitCommonDir =
					siblingReceipt !== null &&
					typeof siblingReceipt === "object" &&
					!Array.isArray(siblingReceipt) &&
					typeof siblingReceipt.gitCommonDirectory === "string" &&
					siblingReceipt.gitCommonDirectory.length > 0
						? await realpath(siblingReceipt.gitCommonDirectory).catch(() =>
								resolve(siblingReceipt.gitCommonDirectory),
							)
						: null;
				const siblingGitCommonDirMatches = siblingGitCommonDir === currentGitCommonDir;
				// 桶目录路径不含仓库身份，若同桶收据明确声明了另一仓库的 gitCommonDirectory，必须跳过以免跨仓误伤
				if (siblingGitCommonDir && !siblingGitCommonDirMatches) continue;

				const siblingFailed =
					siblingReceipt !== null &&
					typeof siblingReceipt === "object" &&
					(siblingReceipt.status === "failed" ||
						(Number.isInteger(siblingReceipt.exitCode) && siblingReceipt.exitCode !== 0));
				if (
					!siblingReceipt ||
					typeof siblingReceipt !== "object" ||
					Array.isArray(siblingReceipt) ||
					siblingReceipt.kind !== "cline-kanban-shared-validation-receipt"
				) {
					if (isReceiptBucketDir || siblingReceipt?.suiteScope === receipt.suiteScope) {
						foundCorruptedSibling = true;
						if (siblingFailed) foundAnyFailedSibling = true;
						supersededByNewerFailureReason ??= `同验证桶存在缺少合法 kind 的损坏收据：${sibling.name}`;
					}
					continue;
				}

				const siblingHasValidTimestamps =
					typeof siblingReceipt.startedAtIso === "string" &&
					Number.isFinite(Date.parse(siblingReceipt.startedAtIso)) &&
					typeof siblingReceipt.concludedAtIso === "string" &&
					Number.isFinite(Date.parse(siblingReceipt.concludedAtIso));
				const siblingHasValidPassedConclusion =
					siblingReceipt.status === "passed" && siblingReceipt.exitCode === 0;
				const siblingHasValidFailedConclusion =
					siblingReceipt.status === "failed" &&
					Number.isInteger(siblingReceipt.exitCode) &&
					siblingReceipt.exitCode !== 0;
				const siblingHasValidConclusion = siblingHasValidPassedConclusion || siblingHasValidFailedConclusion;
				const siblingMatchesThisBucket =
					siblingGitCommonDirMatches &&
					siblingReceipt.schemaVersion === 1 &&
					siblingReceipt.suiteScope === receipt.suiteScope &&
					siblingReceipt.subtreeScope === receipt.subtreeScope &&
					doesSharedReceiptArgvMatchSuiteScope(siblingReceipt.argv, siblingReceipt.suiteScope) &&
					siblingReceipt.subtreeFingerprint?.targetFingerprintSha256 ===
						receipt.subtreeFingerprint.targetFingerprintSha256 &&
					siblingReceipt.environment?.dependencyScope === expectedDependencyScope &&
					siblingReceipt.environment?.environmentKeySha256 === receipt.environment.environmentKeySha256 &&
					siblingReceipt.environment?.environmentKeySha256 ===
						computeExpectedSharedReceiptEnvironmentKeySha256(
							siblingReceipt.environment,
							expectedDependencyScope,
						);

				if (!siblingHasValidTimestamps || !siblingHasValidConclusion || !siblingMatchesThisBucket) {
					// 若位于同一目标指纹桶内且字段/时间戳/结论损坏（如 status/exitCode 为 null 或缺 kind/gitCommonDirectory），
					// 按 fail-closed 阻断旧 passed（且若同桶内存在任意失败记录则直接判 failed）
					if (isReceiptBucketDir || siblingReceipt.suiteScope === receipt.suiteScope) {
						foundCorruptedSibling = true;
						if (siblingFailed) foundAnyFailedSibling = true;
						supersededByNewerFailureReason ??= `同验证桶存在损坏的共享收据（时间戳、结论或结构非法）：${sibling.name}`;
					}
					continue;
				}
				if (siblingFailed) {
					foundAnyFailedSibling = true;
					if (compareSharedReceiptRecency(siblingReceipt, receipt) >= 0) {
						effectiveStatus = "failed";
						supersededByNewerFailureReason = `同验证桶存在更新的失败收据：${sibling.name}`;
						break;
					}
				}
			}
			if (effectiveStatus === "passed" && foundCorruptedSibling) {
				effectiveStatus = foundAnyFailedSibling ? "failed" : "unproven";
			}
		}

		sourceValidationCheckResults.push({
			commandKeys,
			argv: receipt.argv,
			coverage: [receipt.suiteScope, receipt.subtreeScope],
			taskId: null,
			evidencePath: resolvedReceiptPath,
			evidenceSha256: receiptSha256,
			proofFiles,
			environmentCompatible,
			status: effectiveStatus,
			sourceFormat: "cline-kanban-shared-validation-receipt",
			startedAt: receipt.startedAtIso,
			concludedAt: receipt.concludedAtIso,
			...(supersededByNewerFailureReason ? { ineligibleReason: supersededByNewerFailureReason } : {}),
		});
	}

	const consumedPaths = new Set();
	for (const evidencePath of new Set(sourceValidationEvidenceFilePaths.map((path) => resolve(path)))) {
		try {
			const filename = basename(evidencePath);
			const directory = dirname(evidencePath);
			const checkCountBefore = sourceValidationCheckResults.length;
			if (filename === REPORT_FILENAME) {
				await readPriorDeploymentValidation(evidencePath);
			} else if (filename === "operation-state.json") {
				await readStandardOperation(evidencePath);
			} else if (filename === "current-tree-validation.json") {
				await readStandardOperation(join(directory, "../../operation-state.json"), evidencePath);
			} else if (
				["final-complete-tree-verification-evidence.json", "commit-and-base-branch-sync-result.json"].includes(filename)
			) {
				if (consumedPaths.has(directory)) continue;
				consumedPaths.add(directory);
				await readHandbackEvidenceBundle(directory);
			} else if (filename === "run.json" || filename === "validation.json") {
				if (consumedPaths.has(directory)) continue;
				consumedPaths.add(directory);
				await readNativeRvfValidation(directory);
			} else if (filename.endsWith(".json")) {
				const peek = await readBoundedJsonEvidenceFile(evidencePath);
				if (peek?.kind === "cline-kanban-shared-validation-receipt") {
					await readSharedValidationReceipt(evidencePath);
				} else {
					throw new Error("不支持的源码验证原件入口；等待本次候选补验");
				}
			} else {
				throw new Error("不支持的源码验证原件入口；等待本次候选补验");
			}
			for (const check of sourceValidationCheckResults.slice(checkCountBefore)) check.boundEvidencePath = evidencePath;
		} catch (error) {
			addIssue(evidencePath, error);
		}
	}
	return sourceValidationCheckResults;
}

function validateFrozenSourceValidationPlan(plan) {
	assert(
		plan.schemaVersion === 1 && Array.isArray(plan.commands) && plan.commands.length > 0,
		"必须提供非空 schemaVersion=1 验证计划，不默认运行全量测试",
	);
	for (const command of plan.commands) {
		assert(
			typeof command.name === "string" && command.name && stringArray(command.argv),
			"验证计划缺少名称或实际 argv",
		);
		const effectiveArgv = [...command.argv];
		if (basename(effectiveArgv[0]) === "env") {
			effectiveArgv.shift();
			while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(effectiveArgv[0] || "")) effectiveArgv.shift();
			assert(effectiveArgv[0] && !effectiveArgv[0].startsWith("-"), "env 仅支持明确的变量赋值和源码检查命令");
		}
		assert(
			!["git", "bash", "sh", "zsh", "kanban"].includes(basename(effectiveArgv[0])),
			"验证计划不得执行 Git、shell 或部署命令",
		);
		if (basename(effectiveArgv[0]) === "npm") {
			const action = effectiveArgv[effectiveArgv.indexOf("run") + 1];
			assert(
				effectiveArgv.includes("run") &&
					/^(?:typecheck|lint|check(?::[a-z-]+)?|test(?::[a-z-]+)?|web:(?:test(?::[a-z-]+)?|typecheck))$/.test(action),
				"npm 计划只能声明源码检查，不得构建、安装、发布或重启",
			);
		}
		assert(
			command.timeoutMs === undefined ||
				(Number.isInteger(command.timeoutMs) && command.timeoutMs > 0 && command.timeoutMs <= 3_600_000),
			"检查超时必须在一小时以内",
		);
	}
}

function readProcessStartIdentity(pid) {
	const observed = spawnSync("ps", ["-p", String(pid), "-o", "lstart="], {
		encoding: "utf8",
		env: { ...process.env, LC_ALL: "C" },
	});
	return observed.status === 0 ? observed.stdout.trim() || null : null;
}

function isRecordedProcessStillRunning(pid, expectedStartIdentity = null) {
	try {
		process.kill(pid, 0);
		const currentIdentity = expectedStartIdentity ? readProcessStartIdentity(pid) : null;
		return !currentIdentity || currentIdentity === expectedStartIdentity;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		return true;
	}
}

function isRecordedProcessGroupStillRunning(processGroupId) {
	try {
		process.kill(-processGroupId, 0);
		return true;
	} catch (error) {
		if (error.code === "ESRCH") return false;
		return true;
	}
}

async function acquireSourceValidationOutputOwnership() {
	const path = join(sourceValidationOutputDirectory, "source-validation-preparation-owner.json");
	const ownershipToken = randomUUID();
	const preparedPath = `${path}.${ownershipToken}.prepared`;
	const file = await open(preparedPath, "wx", 0o600);
	try {
		await file.writeFile(
			JSON.stringify({
				processId: process.pid,
				processStartIdentity: readProcessStartIdentity(process.pid),
				ownershipToken,
			}),
		);
		await file.sync();
	} finally {
		await file.close();
	}
	try {
		// 完整持久化后再原子认领，进程退出不能留下半份归属记录挡住恢复。
		await link(preparedPath, path);
		const directory = await open(sourceValidationOutputDirectory, "r");
		try {
			await directory.sync();
		} finally {
			await directory.close();
		}
		return async () => {
			const owner = await readBoundedJsonEvidenceFile(path);
			assert(owner.ownershipToken === ownershipToken, "源码验证的执行归属已变化，不能删除其他执行者的归属记录");
			await unlink(path);
		};
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		const owner = await readBoundedJsonEvidenceFile(path);
		assert(
			Number.isInteger(owner.processId) &&
				!isRecordedProcessStillRunning(owner.processId, owner.processStartIdentity),
			"同一报告已有执行者，等待其退出后自动接续",
		);
		await unlink(path);
		return acquireSourceValidationOutputOwnership();
	} finally {
		await unlink(preparedPath);
	}
}

function findSourceValidationSupervisorProcess(launchToken) {
	const observed = spawnSync("ps", ["-ax", "-o", "pid=,command="], {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		env: { ...process.env, LC_ALL: "C" },
	});
	if (observed.status !== 0) return { available: false, processId: null };
	const line = observed.stdout.split("\n").find((entry) => entry.includes(launchToken));
	const processId = line ? Number.parseInt(line.trim(), 10) : null;
	return { available: true, processId: Number.isInteger(processId) ? processId : null };
}

function sourceValidationAttemptPredatesCurrentBoot(attempt) {
	const startedAt = Date.parse(attempt.startedAt);
	return Number.isFinite(startedAt) && startedAt < Date.now() - uptime() * 1000;
}

async function finalizeSourceValidationAttempt(
	attempt,
	result,
	state,
	statePath,
	sourceCheckoutPath,
	expectedSourceSnapshot,
) {
	let sourceRemainedUnchanged = false;
	try {
		sourceRemainedUnchanged =
			JSON.stringify(
				await captureVerifiedCandidateSourceSnapshot(sourceCheckoutPath, expectedSourceSnapshot.commit),
			) === JSON.stringify(expectedSourceSnapshot.snapshot);
	} catch (error) {
		attempt.sourceSnapshotRejectionReason = String(error.message || error);
	}
	Object.assign(attempt, result, {
		childProcessId: result.childProcessId ?? attempt.childProcessId ?? null,
		childProcessStartIdentity: result.childProcessStartIdentity ?? attempt.childProcessStartIdentity ?? null,
		status: !sourceRemainedUnchanged
			? "source_changed_during_validation"
			: stopped ? "interrupted"
				: classifyLocalDeploymentNativeValidationExit({ ...result, spawnError: attempt.spawnError ?? result.spawnError }),
		stdoutSha256: await computeEvidenceFileSha256Once(attempt.stdoutPath),
		stderrSha256: await computeEvidenceFileSha256Once(attempt.stderrPath),
		concludedAt: result.concludedAt || new Date().toISOString(),
	});
	await writeJsonFileDurablyWhenChanged(statePath, state);
}

async function interruptSourceValidationAttempt(attempt, state, statePath, reason) {
	Object.assign(attempt, { status: "interrupted", recoveryReason: reason, concludedAt: new Date().toISOString() });
	await writeJsonFileDurablyWhenChanged(statePath, state);
}

async function reconcileRunningSourceValidationAttempt(
	attempt,
	state,
	statePath,
	sourceCheckoutPath,
	expectedSourceSnapshot,
) {
	if (attempt.nativeSupervisionPath && attempt.launchToken) {
		const supervision = await readOptionalJsonEvidenceFile(attempt.nativeSupervisionPath);
		if (supervision) {
			assert(
				supervision.launchToken === attempt.launchToken &&
					JSON.stringify(supervision.argv) === JSON.stringify(attempt.argv),
				"原验证监督记录与接续尝试不匹配",
			);
			if (supervision.status === "completed") {
				await finalizeSourceValidationAttempt(
					attempt,
					supervision,
					state,
					statePath,
					sourceCheckoutPath,
					expectedSourceSnapshot,
				);
				return "completed";
			}
			const processAlive = [
				[supervision.supervisorProcessId, supervision.supervisorProcessStartIdentity],
				[supervision.childProcessId, supervision.childProcessStartIdentity],
			].some(([pid, startIdentity]) => pid && isRecordedProcessStillRunning(pid, startIdentity));
			if (processAlive) return "running";
			const hasNativeProcessGroup =
				Number.isInteger(supervision.processGroupId) &&
				supervision.processGroupId > 0 &&
				supervision.processGroupId === supervision.supervisorProcessId;
			if (!supervision.childProcessId && hasNativeProcessGroup) {
				if (isRecordedProcessGroupStillRunning(supervision.processGroupId)) return "running";
			} else if (!supervision.childProcessId && !sourceValidationAttemptPredatesCurrentBoot(attempt)) {
				return "running";
			}
			await interruptSourceValidationAttempt(
				attempt,
				state,
				statePath,
				"监督进程与实际子进程均已退出，原尝试按中断接续",
			);
			return "interrupted";
		}
		if (
			attempt.childProcessId &&
			isRecordedProcessStillRunning(attempt.childProcessId, attempt.childProcessStartIdentity)
		)
			return "running";
		const observed = findSourceValidationSupervisorProcess(attempt.launchToken);
		if (!observed.available) return "running";
		if (observed.processId) {
			attempt.supervisorProcessId = observed.processId;
			attempt.supervisorProcessStartIdentity = readProcessStartIdentity(observed.processId);
			await writeJsonFileDurablyWhenChanged(statePath, state);
			return "running";
		}
		await interruptSourceValidationAttempt(
			attempt,
			state,
			statePath,
			"唯一启动标识没有存活监督进程，确认无需继续等待后接续",
		);
		return "interrupted";
	}
	if (attempt.childProcessId) {
		if (isRecordedProcessStillRunning(attempt.childProcessId, attempt.childProcessStartIdentity)) return "running";
		await interruptSourceValidationAttempt(attempt, state, statePath, "旧格式记录的实际子进程已退出");
		return "interrupted";
	}
	if (sourceValidationAttemptPredatesCurrentBoot(attempt)) {
		await interruptSourceValidationAttempt(attempt, state, statePath, "旧格式尝试早于本次系统启动，可安全接续");
		return "interrupted";
	}
	return "running";
}

async function executeMissingSourceValidationCheckWithResume(
	command,
	key,
	state,
	statePath,
	sourceCheckoutPath,
	contextFingerprint,
	commandFingerprint,
	expectedSourceSnapshot,
	testPtyLifetimeDirectory,
) {
	const commandIdentity = createSourceValidationCommandIdentityKey(command.argv, sourceCheckoutPath);
	for (const attempt of state.attempts) {
		if (attempt.sourceValidationCommandIdentityKey !== commandIdentity || attempt.status !== "running") continue;
		if (
			(await reconcileRunningSourceValidationAttempt(
				attempt,
				state,
				statePath,
				sourceCheckoutPath,
				expectedSourceSnapshot,
			)) === "running"
		)
			return {
				name: command.name,
				decision: "machine_evidence_pending",
				reason: "同项原验证监督或子进程尚未确认退出，不重复执行",
			};
	}
	const previous = state.attempts.filter((attempt) => attempt.checkKey === key);
	const sameCheck = state.attempts.filter(
		(attempt) =>
			attempt.contextFingerprintSha256 === contextFingerprint &&
			attempt.commandEnvironmentFingerprintSha256 === commandFingerprint &&
			attempt.sourceValidationCommandIdentityKey === commandIdentity,
	);
	const previousConclusion = sameCheck.findLast(isConclusiveLocalDeploymentNativeValidationAttempt);
	if (previousConclusion?.status === "failed")
		return { name: command.name, decision: "quality_validation_failed", evidencePath: statePath };
	const completed = sameCheck.findLast((attempt) => attempt.status === "passed");
	if (completed) {
		for (const stream of ["stdout", "stderr"])
			assert(
				(await computeEvidenceFileSha256Once(completed[`${stream}Path`])) === completed[`${stream}Sha256`],
				"已完成检查的日志损坏",
			);
		return { ...completed, decision: "reused_previous_execution" };
	}
	if (previous.length >= 2)
		return {
			name: command.name,
			decision: "machine_evidence_pending",
			reason: "同一输入的两次执行预算已用完；候选、计划或环境变化后重验",
		};
	if (stopped)
		return { name: command.name, decision: "machine_evidence_pending", reason: "已收到 Stop，不启动后续检查" };
	assert(
		JSON.stringify(
			await captureVerifiedCandidateSourceSnapshot(sourceCheckoutPath, expectedSourceSnapshot.commit),
		) === JSON.stringify(expectedSourceSnapshot.snapshot),
		"补验开始前候选发生变化",
	);
	const attemptDirectory = join(
		sourceValidationOutputDirectory,
		"source-validation-command-originals",
		key,
		String(previous.length + 1),
	);
	await mkdir(attemptDirectory, { recursive: true });
	const attempt = {
		name: command.name,
		checkKey: key,
		contextFingerprintSha256: contextFingerprint,
		commandEnvironmentFingerprintSha256: commandFingerprint,
		sourceValidationCommandIdentityKey: commandIdentity,
		argv: command.argv,
		cwd: sourceCheckoutPath,
		status: "running",
		startedAt: new Date().toISOString(),
		launchToken: randomUUID(),
		nativeSupervisionPath: join(attemptDirectory, "native-supervision.json"),
		stdoutPath: join(attemptDirectory, "stdout"),
		stderrPath: join(attemptDirectory, "stderr"),
	};
	state.attempts.push(attempt);
	await writeJsonFileDurablyWhenChanged(statePath, state);
	const stdout = await open(attempt.stdoutPath, "wx", 0o600);
	const stderr = await open(attempt.stderrPath, "wx", 0o600);
	try {
		const result = await new Promise((resolveResult) => {
			const supervisor = spawn(
				process.execPath,
				[
					fileURLToPath(import.meta.url),
					"--supervise-source-validation-check",
					"--record",
					attempt.nativeSupervisionPath,
					"--cwd",
					sourceCheckoutPath,
					"--timeout-ms",
					String(command.timeoutMs ?? 900_000),
					"--launch-token",
					attempt.launchToken,
					...(testPtyLifetimeDirectory ? ["--test-pty-lifetime-directory", testPtyLifetimeDirectory] : []),
					"--",
					...command.argv,
				],
				{
					cwd: sourceCheckoutPath,
					detached: true,
					stdio: ["ignore", stdout.fd, stderr.fd],
					env: currentSourceValidationProcessEnvironment(),
				},
			);
			activeChild = supervisor;
			attempt.supervisorProcessId = supervisor.pid ?? null;
			attempt.supervisorProcessStartIdentity = supervisor.pid
				? readProcessStartIdentity(supervisor.pid)
				: null;
			const persisted = writeJsonFileDurablyWhenChanged(statePath, state);
			supervisor.once("error", (error) => {
				attempt.spawnError = error.message;
			});
			supervisor.once("close", async (_exitCode, signal) => {
				try {
					await persisted;
					const supervision = await readOptionalJsonEvidenceFile(attempt.nativeSupervisionPath);
					resolveResult(
						supervision?.status === "completed"
							? supervision
							: { exitCode: null, signal, interrupted: true },
					);
				} catch (error) {
					resolveResult({ exitCode: null, signal: null, persistenceError: error.message, interrupted: true });
				}
			});
		});
		activeChild = null;
		await stdout.sync();
		await stderr.sync();
		await finalizeSourceValidationAttempt(
			attempt,
			result,
			state,
			statePath,
			sourceCheckoutPath,
			expectedSourceSnapshot,
		);
		return {
			...attempt,
			decision:
				attempt.status === "passed"
					? "executed_missing_check"
					: attempt.status === "failed" ? "quality_validation_failed" : "machine_evidence_pending",
		};
	} finally {
		await stdout.close();
		await stderr.close();
	}
}

async function superviseSourceValidationCheck() {
	const separator = process.argv.indexOf("--", 3);
	assert(separator > 0, "监督命令缺少实际 argv 分隔符");
	const { values } = parseArgs({
		args: process.argv.slice(3, separator),
		options: {
			record: { type: "string" },
			cwd: { type: "string" },
			"timeout-ms": { type: "string" },
			"launch-token": { type: "string" },
			"test-pty-lifetime-directory": { type: "string" },
		},
	});
	const argv = process.argv.slice(separator + 1);
	assert(
		stringArray(argv) && isAbsolute(values.record || "") && isAbsolute(values.cwd || "") && values["launch-token"],
		"监督记录、工作目录、启动标识或实际 argv 缺失",
	);
	const timeoutMs = Number(values["timeout-ms"]);
	assert(Number.isInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= 3_600_000, "监督超时无效");
	const record = {
		schemaVersion: 1,
		launchToken: values["launch-token"],
		argv,
		supervisorProcessId: process.pid,
		supervisorProcessStartIdentity: readProcessStartIdentity(process.pid),
		processGroupId: process.pid,
		status: "running",
		startedAt: new Date().toISOString(),
	};
	await writeJsonFileDurablyWhenChanged(values.record, record);
	const environment = currentSourceValidationProcessEnvironment();
	// 部署源码验证监督器显式允许执行冻结计划里的全量验证命令，避免在离线/独立 supervisor 或任务会话下被任务全量护栏误拦。
	environment.KANBAN_ALLOW_FULL_TEST_SUITE = "1";
	if (values["test-pty-lifetime-directory"])
		environment.CLINE_KANBAN_TEST_PTY_LIFETIME_RECORDS_DIRECTORY = values["test-pty-lifetime-directory"];
	const child = spawn(argv[0], argv.slice(1), {
		cwd: values.cwd,
		detached: false,
		stdio: ["ignore", 1, 2],
		env: environment,
	});
	activeChild = child;
	record.childProcessId = child.pid ?? null;
	record.childProcessStartIdentity = child.pid ? readProcessStartIdentity(child.pid) : null;
	const timeout = setTimeout(() => {
		try {
			process.kill(-process.pid, "SIGKILL");
		} catch {}
	}, timeoutMs);
	const completed = new Promise((resolveCompleted) => {
		child.once("error", (error) => {
			record.spawnError = error.message;
		});
		child.once("close", (exitCode, signal) => {
			resolveCompleted({ exitCode, signal });
		});
	});
	await writeJsonFileDurablyWhenChanged(values.record, record);
	const result = await completed;
	clearTimeout(timeout);
	Object.assign(record, result, {
		status: "completed",
		interrupted: stopped || result.exitCode === null || isSourceValidationInterruptedExitCode(result.exitCode),
		concludedAt: new Date().toISOString(),
	});
	await writeJsonFileDurablyWhenChanged(values.record, record);
}

async function readSourceValidationEnvironmentIdentity(sourceCheckoutPath) {
	const validationEnvironmentIdentity = {
		nodeExecutable: await realpath(process.execPath),
		nodeVersion: process.versions.node,
		nodeModulesAbi: process.versions.modules,
		platform: process.platform,
		architecture: process.arch,
		lockfiles: {},
		installedDependencyMetadata: {},
		processEnvironmentSha256: sha256(
			serializePythonCompatibleCommandFingerprintJson(
				Object.fromEntries(Object.entries(currentSourceValidationProcessEnvironment()).filter(([key]) =>
					![
						"KANBAN_OWNED_COMMAND_EXECUTION_NONCE",
						"KANBAN_COMMAND_EXECUTION_ID",
						"KANBAN_COMMAND_EXECUTION_REVOCATION_FILE",
						"KANBAN_BUILD_DISTRIBUTION_OUTPUT_DIRECTORY",
						"KANBAN_ALLOW_FULL_TEST_SUITE",
						"KANBAN_LOCAL_DEPLOYMENT_EXECUTION_ID",
					].includes(key))),
			),
		),
	};
	for (const project of [".", "web-ui", "packages/desktop"]) {
		try {
			validationEnvironmentIdentity.lockfiles[project] = await computeEvidenceFileSha256Once(
				join(sourceCheckoutPath, project, "package-lock.json"),
			);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		try {
			validationEnvironmentIdentity.installedDependencyMetadata[project] = await computeEvidenceFileSha256Once(
				await realpath(join(sourceCheckoutPath, project, "node_modules/.package-lock.json")),
			);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
	}
	return validationEnvironmentIdentity;
}

async function observeSourceValidationAttemptProcess(attempt) {
	if (attempt.nativeSupervisionPath && attempt.launchToken) {
		const supervision = await readOptionalJsonEvidenceFile(attempt.nativeSupervisionPath);
		if (supervision?.status === "completed") return false;
		if (supervision) {
			const alive = [
				[supervision.supervisorProcessId, supervision.supervisorProcessStartIdentity],
				[supervision.childProcessId, supervision.childProcessStartIdentity],
			].some(([pid, startIdentity]) => pid && isRecordedProcessStillRunning(pid, startIdentity));
			if (alive) return true;
			const hasNativeProcessGroup =
				Number.isInteger(supervision.processGroupId) &&
				supervision.processGroupId > 0 &&
				supervision.processGroupId === supervision.supervisorProcessId;
			if (!supervision.childProcessId && hasNativeProcessGroup)
				return isRecordedProcessGroupStillRunning(supervision.processGroupId);
			return !supervision.childProcessId && !sourceValidationAttemptPredatesCurrentBoot(attempt) ? "unknown" : false;
		}
		if (
			attempt.childProcessId &&
			isRecordedProcessStillRunning(attempt.childProcessId, attempt.childProcessStartIdentity)
		)
			return true;
		const observed = findSourceValidationSupervisorProcess(attempt.launchToken);
		return observed.available ? Boolean(observed.processId) : "unknown";
	}
	if (attempt.childProcessId)
		return isRecordedProcessStillRunning(attempt.childProcessId, attempt.childProcessStartIdentity);
	return sourceValidationAttemptPredatesCurrentBoot(attempt) ? false : "unknown";
}

async function observeSourceValidationRecoveryEvidence(values, sourceCheckoutPath, commit) {
	readOnlyRecoveryObservation = true;
	const state = await readOptionalJsonEvidenceFile(
		join(sourceValidationOutputDirectory, "source-validation-execution-state.json"),
	);
	const gitCommonDirectory = resolve(
		sourceCheckoutPath,
		runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", "--git-common-dir"]).trim(),
	);
	let candidateSourceObservation;
	const validationEnvironmentIdentity = await readSourceValidationEnvironmentIdentity(sourceCheckoutPath);
	try {
		const snapshot = await captureVerifiedCandidateSourceSnapshot(sourceCheckoutPath, commit);
		const available = await readReferencedSourceValidationChecks(
			sourceCheckoutPath,
			gitCommonDirectory,
			snapshot.treeOid,
			snapshot.contentManifestSha256,
			values["source-validation-evidence-file-path"],
			validationEnvironmentIdentity,
		);
		candidateSourceObservation = {
			snapshot,
			evidence: available.map((check) => [
				check.evidencePath,
				check.evidenceSha256,
				check.status,
				check.environmentCompatible,
			]),
			evidenceDiscoveryIssues,
		};
	} catch (error) {
		candidateSourceObservation = { unavailableReason: String(error.message || error) };
	}
	const semanticObservation = {
		candidateSourceObservation,
		validationEnvironmentIdentity,
		validationPlan: values["validation-plan"] ? await readOptionalJsonEvidenceFile(values["validation-plan"]) : null,
		unfinishedChecks: await Promise.all(
			(state?.attempts || [])
				.filter((attempt) => ["running", "interrupted"].includes(attempt.status))
				.map(async (attempt) => ({
					checkKey: attempt.checkKey,
					status: attempt.status,
					processStillRunning: await observeSourceValidationAttemptProcess(attempt),
				})),
		),
	};
	process.stdout.write(
		`${JSON.stringify({
			evidenceSha256: sha256(JSON.stringify(semanticObservation)),
			sourceValidationDiscoveryCompleted: Boolean(candidateSourceObservation.snapshot),
		})}\n`,
	);
}

async function main() {
	const { values } = parseArgs({
		options: {
			"source-checkout-path": { type: "string" },
			"candidate-source-commit": { type: "string" },
			"runtime-home-directory": { type: "string" },
			"output-directory": { type: "string" },
			"validation-plan": { type: "string" },
			"source-validation-evidence-file-path": { type: "string", multiple: true, default: [] },
			"inspect-only": { type: "boolean", default: false },
			"isolate-test-pty-lifetime": { type: "boolean", default: false },
			"observe-recovery-evidence": { type: "boolean", default: false },
		},
	});
	for (const key of ["source-checkout-path", "runtime-home-directory", "output-directory"])
		assert(values[key] && isAbsolute(values[key]), `必须提供绝对路径 --${key}`);
	assert(
		values["source-validation-evidence-file-path"].every((path) => isAbsolute(path) && !path.includes("\0")),
		"源码验证原件必须使用绝对文件路径",
	);
	const sourceCheckoutPath = await realpath(values["source-checkout-path"]);
	const commit = values["candidate-source-commit"];
	assert(OBJECT_ID_PATTERN.test(commit || ""), "候选必须是完整 commit SHA，不能使用 HEAD/latest 等浮动引用");
	sourceValidationOutputDirectory = await resolveProspectiveDirectoryRealpath(values["output-directory"]);
	assert(
		!isPathInsideDirectory(sourceCheckoutPath, sourceValidationOutputDirectory),
		"报告必须写入源码目录之外的持久位置",
	);
	if (values["observe-recovery-evidence"])
		return observeSourceValidationRecoveryEvidence(values, sourceCheckoutPath, commit);
	await mkdir(sourceValidationOutputDirectory, { recursive: true });
	const release = await acquireSourceValidationOutputOwnership();
	try {
		const frozenPreparerSha256 = sha256(sourceValidationPreparerContents);
		const frozenPreparerPath = join(
			sourceValidationOutputDirectory,
			`frozen-source-validation-preparer-${frozenPreparerSha256}.mjs`,
		);
		let existingFrozenBytes = null;
		try {
			existingFrozenBytes = await readFile(frozenPreparerPath);
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		if (!existingFrozenBytes || sha256(existingFrozenBytes) !== frozenPreparerSha256) {
			if (existingFrozenBytes)
				await rename(frozenPreparerPath, `${frozenPreparerPath}.rejected-${sha256(existingFrozenBytes)}`);
			const frozen = await open(frozenPreparerPath, "wx", 0o600);
			try {
				await frozen.writeFile(sourceValidationPreparerContents);
				await frozen.sync();
			} finally {
				await frozen.close();
			}
		}
		const preparationCommand = [
			process.execPath,
			frozenPreparerPath,
			"--source-checkout-path",
			sourceCheckoutPath,
			"--candidate-source-commit",
			commit,
			"--runtime-home-directory",
			values["runtime-home-directory"],
			"--output-directory",
			sourceValidationOutputDirectory,
			...(values["validation-plan"] ? ["--validation-plan", resolve(values["validation-plan"])] : []),
			...(values["isolate-test-pty-lifetime"] ? ["--isolate-test-pty-lifetime"] : []),
			...values["source-validation-evidence-file-path"].flatMap((path) => ["--source-validation-evidence-file-path", path]),
		];
		const gitCommonDirectory = resolve(
			sourceCheckoutPath,
			runReadOnlyGitCommand(sourceCheckoutPath, ["rev-parse", "--git-common-dir"]).trim(),
		);
		const { treeOid, contentManifestSha256 } = await captureVerifiedCandidateSourceSnapshot(
			sourceCheckoutPath,
			commit,
		);
		const validationEnvironmentIdentity = await readSourceValidationEnvironmentIdentity(sourceCheckoutPath);
		const availableSourceValidationChecks = await readReferencedSourceValidationChecks(
			sourceCheckoutPath,
			gitCommonDirectory,
			treeOid,
			contentManifestSha256,
			values["source-validation-evidence-file-path"],
			validationEnvironmentIdentity,
		);
		const plan = values["validation-plan"] ? await readBoundedJsonEvidenceFile(values["validation-plan"]) : null;
		if (plan) validateFrozenSourceValidationPlan(plan);
		const testPtyLifetimeDirectory = values["isolate-test-pty-lifetime"]
			? join(sourceValidationOutputDirectory, "isolated-pty-lifetime")
			: null;
		if (testPtyLifetimeDirectory && !values["inspect-only"]) {
			await mkdir(testPtyLifetimeDirectory, { recursive: true, mode: 0o700 });
			assert(
				(await realpath(testPtyLifetimeDirectory)) === testPtyLifetimeDirectory,
				"PTY 测试生命周期目录不能越出隔离验证目录",
			);
		}
		const contextFingerprint = sha256(
			JSON.stringify({
				sourceCheckoutPath: sourceCheckoutPath,
				gitCommonDirectory: gitCommonDirectory,
				treeOid,
				contentManifestSha256,
				validationEnvironmentIdentity,
			}),
		);
		const boundEvidencePaths = new Set(values["source-validation-evidence-file-path"].map((path) => resolve(path)));
		const statePath = join(sourceValidationOutputDirectory, "source-validation-execution-state.json");
		const state = (await readOptionalJsonEvidenceFile(statePath)) || { schemaVersion: 1, attempts: [] };
		assert(state.schemaVersion === 1 && Array.isArray(state.attempts), "验证接续记录格式不合法");
		for (const imported of state.importedEvidence || []) {
			if (
				imported.contextFingerprintSha256 !== contextFingerprint ||
				!boundEvidencePaths.has(imported.check?.boundEvidencePath)
			)
				continue;
			try {
				assert(sha256(JSON.stringify(imported.check)) === imported.checkSha256, "已接受证据的接续记录摘要不匹配");
				try {
					await lstat(imported.check.evidencePath);
					continue;
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
				for (const snapshot of imported.snapshots) {
					assert(
						isPathInsideDirectory(sourceValidationOutputDirectory, resolve(snapshot.snapshotPath)) &&
							(await computeEvidenceFileSha256Once(snapshot.snapshotPath)) === snapshot.sha256,
						"已消费证据的持久副本损坏",
					);
					evidenceSnapshots.set(snapshot.sha256, snapshot);
				}
				const originalRecord = imported.snapshots.find((snapshot) => snapshot.sha256 === imported.check.evidenceSha256);
				if (await retainsLocalDeploymentNativeValidationConclusion(imported.check, originalRecord?.snapshotPath))
					availableSourceValidationChecks.push(imported.check);
			} catch (error) {
				evidenceDiscoveryIssues.push({ evidencePath: imported.check?.evidencePath, reason: error.message });
			}
		}
		const fingerprint = sha256(
			JSON.stringify({
				contextFingerprint,
				plan,
				evidence: availableSourceValidationChecks
					.map((check) => [check.evidencePath, check.evidenceSha256, check.status, check.environmentCompatible])
					.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
			}),
		);
		const sourceValidationCheckResults = [];
		for (const command of plan?.commands || []) {
			const commandIdentity = createSourceValidationCommandIdentityKey(command.argv, sourceCheckoutPath);
			const commandFingerprint = await computeSourceValidationCommandEnvironmentFingerprint(
				command.argv,
				sourceCheckoutPath,
			);
			const checkKey = sha256(`${fingerprint}:${commandIdentity}:${commandFingerprint}`);
			const checkEvidenceMismatches = availableSourceValidationChecks
				.filter((record) => !record.commandKeys.includes(commandIdentity) || !record.environmentCompatible)
				.map((record) => ({
					evidencePath: record.evidencePath,
					reason: record.commandKeys.includes(commandIdentity) ? "validation_environment_mismatch" : "command_coverage_mismatch",
				}));
			const matches = availableSourceValidationChecks.filter(
				(record) =>
					record.commandKeys.includes(commandIdentity) &&
					(record.environmentCompatible ||
						(record.status !== "passed" && record.sourceFormat !== "local-deployment-native-validation")),
			);
			const previousConclusion = state.attempts.findLast(
				(attempt) =>
					attempt.contextFingerprintSha256 === contextFingerprint &&
					attempt.commandEnvironmentFingerprintSha256 === commandFingerprint &&
					attempt.sourceValidationCommandIdentityKey === commandIdentity &&
					isConclusiveLocalDeploymentNativeValidationAttempt(attempt),
			);
			const latest = selectLatestSourceValidationConclusion([
				...matches,
				...(previousConclusion ? [previousConclusion] : []),
			]);
			if (latest?.status === "failed")
				sourceValidationCheckResults.push({
					name: command.name,
					decision: "quality_validation_failed",
					reason: "当前完整树有尚未被后续记录替代的同项失败",
					evidencePath: latest.evidencePath || statePath,
				});
			else if (latest?.status === "passed" && latest.commandKeys && latest.environmentCompatible)
				sourceValidationCheckResults.push({
					name: command.name,
					decision: "reused_source_evidence",
					evidencePath: latest.evidencePath,
					evidenceSha256: latest.evidenceSha256,
				});
			else if (values["inspect-only"])
				sourceValidationCheckResults.push({
					name: command.name,
					decision: "missing_check",
					reason: "没有同候选、同命令及可比较实际环境的有效证据",
				});
			else
				sourceValidationCheckResults.push(
					await executeMissingSourceValidationCheckWithResume(
						command,
						checkKey,
						state,
						statePath,
						sourceCheckoutPath,
						contextFingerprint,
						commandFingerprint,
						{ commit, snapshot: { treeOid, contentManifestSha256 } },
						testPtyLifetimeDirectory,
					),
				);
			if (checkEvidenceMismatches.length && !sourceValidationCheckResults.at(-1).decision.startsWith("reused_"))
				sourceValidationCheckResults.at(-1).evidenceMismatches = checkEvidenceMismatches;
			if (sourceValidationCheckResults.at(-1).decision === "quality_validation_failed" || stopped) break;
		}
		assert(
			JSON.stringify(await captureVerifiedCandidateSourceSnapshot(sourceCheckoutPath, commit)) ===
				JSON.stringify({ treeOid, contentManifestSha256 }),
			"验证期间源码内容改变，不能消费本次结论",
		);
		const status = values["inspect-only"]
			? "inspection_complete"
			: !plan
				? "machine_evidence_pending"
				: sourceValidationCheckResults.some((result) => result.decision === "quality_validation_failed")
					? "quality_validation_failed"
					: sourceValidationCheckResults.some((result) => result.decision === "machine_evidence_pending") ||
							stopped
						? "machine_evidence_pending"
						: "passed";
		const reportPath = join(sourceValidationOutputDirectory, REPORT_FILENAME);
		state.importedEvidence = [
			...(state.importedEvidence || []).filter((entry) => entry.contextFingerprintSha256 !== contextFingerprint),
			...availableSourceValidationChecks.map((check) => ({
				contextFingerprintSha256: contextFingerprint,
				check,
				checkSha256: sha256(JSON.stringify(check)),
				snapshots: [...evidenceSnapshots.values()],
			})),
		];
		await writeJsonFileDurablyWhenChanged(statePath, state);
		const report = {
			sourceValidationPreparationCommand: preparationCommand,
			readOnlyRecoveryEvidenceObservationCommand: [...preparationCommand, "--observe-recovery-evidence"],
			frozenSourceValidationPreparerSha256: frozenPreparerSha256,
			schemaVersion: 1,
			kind: "local-deployment-source-validation-evidence-reuse",
			candidateSourceCommit: commit,
			treeOid,
			contentManifestSha256,
			gitCommonDirectory: gitCommonDirectory,
			sourceCheckoutPath: sourceCheckoutPath,
			validationEnvironmentIdentity,
			inputFingerprintSha256: fingerprint,
			status,
			currentDeploymentEnvironmentVerification: "required_separately",
			availableSourceValidationChecks,
			sourceValidationCheckResults: sourceValidationCheckResults,
			sourceValidationEvidenceFilePaths: [...boundEvidencePaths],
			evidenceDiscoveryIssues,
			consumedEvidenceSnapshots: [...evidenceSnapshots.values()],
			evidenceVerificationStatistics,
			recoveryEvidenceFilePaths: [
				frozenPreparerPath,
				reportPath,
				statePath,
				...(values["validation-plan"] ? [resolve(values["validation-plan"])] : []),
				...Array.from(evidenceSnapshots.values(), (entry) => entry.snapshotPath),
			],
		};
		await writeJsonFileDurablyWhenChanged(reportPath, report);
		const summary = {
			ok: status === "passed",
			status,
			reportPath,
			candidateSourceCommit: commit,
			treeOid,
			availableSourceValidationCheckCount: availableSourceValidationChecks.length,
			reusedSourceValidationCheckCount: sourceValidationCheckResults.filter((result) =>
				result.decision.startsWith("reused_"),
			).length,
			executedMissingSourceValidationCheckCount: sourceValidationCheckResults.filter(
				(result) => result.decision === "executed_missing_check",
			).length,
			unresolvedSourceValidationCheckCount: sourceValidationCheckResults.filter((result) =>
				["missing_check", "machine_evidence_pending", "quality_validation_failed"].includes(result.decision),
			).length,
			evidenceDiscoveryIssueCount: evidenceDiscoveryIssues.length,
			evidenceVerificationStatistics,
		};
		process.stdout.write(`${JSON.stringify(summary)}\n`);
		process.exitCode =
			status === "passed" || status === "inspection_complete" ? 0 : status === "quality_validation_failed" ? 1 : 2;
	} catch (error) {
		await writeJsonFileDurablyWhenChanged(join(sourceValidationOutputDirectory, REPORT_FILENAME), {
			schemaVersion: 1,
			kind: "local-deployment-source-validation-evidence-reuse",
			candidateSourceCommit: commit,
			status: "machine_evidence_pending",
			reason: String(error.message || error),
		});
		throw error;
	} finally {
		await release();
	}
}

if (process.argv[2] === "--supervise-source-validation-check") {
	superviseSourceValidationCheck().catch(() => {
		process.exitCode = 2;
	});
} else {
	main().catch((error) => {
		process.stdout.write(
			`${JSON.stringify({ ok: false, status: "machine_evidence_pending", reason: String(error.message || error) })}\n`,
		);
		process.exitCode = 2;
	});
}
