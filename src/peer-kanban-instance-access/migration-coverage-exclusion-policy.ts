// 跨设备任务迁移与外部实时增量备份共用的「正负覆盖与压缩策略」单一真相源。
//
// 设计原则（基于 9866d/d099a 实证）：
// 1. 硬性负向排除：绝不把凭据、可重建构建/依赖目录、宿主运行时瞬态锁与日志（如 65,535 个
//    filesystem-kernel-write-locks 文件）、或外部系统临时目录垃圾（如占 83.5% 的 /private/tmp/claude-*）
//    带进迁移材料或云端增量备份。
// 2. 适度去重与分流压缩：只对文本/数据库类材料做快速单遍压缩；已压缩的 git_bundle、压缩包与媒体文件一律
//    identity 直传，不做无收益的二次压缩。
// 3. 基础设施无关：导出结构化规则清单，供外部云增量备份或跨境中继任务直接消费。

import { extname } from "node:path";
import type { PeerTaskReleaseMaterialBlob } from "../core/peer-task-claim-protocol-contract";

export const MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION = 1 as const;

export type MigrationExclusionCategory =
	| "credentials_and_secrets"
	| "rebuildable_dependencies_and_build_caches"
	| "host_runtime_transient_and_locks"
	| "external_os_temp_and_harness_spill";

export interface MigrationExclusionDecision {
	excluded: boolean;
	category: MigrationExclusionCategory | null;
	matchedRule: string | null;
}

export const EXCLUDED_CREDENTIAL_FILE_NAMES: ReadonlySet<string> = new Set([
	".credentials.json",
	"credentials.json",
	"auth.json",
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
	".netrc",
	".npmrc",
	".pypirc",
	"cookies.sqlite",
	"login.keychain-db",
]);

export const KNOWN_SAFE_ENV_TEMPLATE_FILE_NAMES: ReadonlySet<string> = new Set([
	".env.example",
	".env.sample",
	".env.template",
	".env.schema",
	".env.defaults",
	".env.dist",
]);

export const EXCLUDED_ENV_FILE_PREFIX_REGEX_SOURCE = "^\\.env(?:\\..+)?$";

export function isExcludedSecretEnvFileName(lowerFileName: string): boolean {
	if (lowerFileName === ".env") return true;
	if (!lowerFileName.startsWith(".env.")) return false;
	return !KNOWN_SAFE_ENV_TEMPLATE_FILE_NAMES.has(lowerFileName);
}

export const EXCLUDED_CREDENTIAL_DIRECTORY_NAMES: ReadonlySet<string> = new Set([".ssh", ".gnupg", ".aws"]);

export const EXCLUDED_CREDENTIAL_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
	".pem",
	".key",
	".p12",
	".pfx",
	".jks",
	".keystore",
	".keychain",
	".keychain-db",
]);

export const EXCLUDED_REBUILDABLE_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
	"node_modules",
	"dist",
	"build",
	"out",
	".next",
	".nuxt",
	".turbo",
	".parcel-cache",
	".vite",
	".svelte-kit",
	"target",
	".venv",
	"venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
	".gradle",
	".pnpm-store",
	".yarn",
	".cache",
]);

export const EXCLUDED_HOST_RUNTIME_TRANSIENT_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
	"filesystem-kernel-write-locks",
	"runtime-process-logs",
	"runtime-process-instance-heartbeats",
	"agent-session-pty-host",
	"task-lifecycle-operation-locks",
	"peer-task-release-batch-scratch",
]);

// 正常的源码依赖锁文件（如 Cargo.lock、yarn.lock）不属于宿主运行时瞬态锁，不能被 .lock 后缀误杀。
export const KNOWN_DEPENDENCY_LOCKFILE_NAMES: ReadonlySet<string> = new Set([
	"cargo.lock",
	"yarn.lock",
	"uv.lock",
	"poetry.lock",
	"gemfile.lock",
	"composer.lock",
	"flake.lock",
	"bun.lock",
	"podfile.lock",
	"pdm.lock",
	"pubspec.lock",
	"mix.lock",
	"gradle.lockfile",
]);

export const EXCLUDED_HOST_RUNTIME_TRANSIENT_SUFFIXES: readonly string[] = [
	".sock",
	".socket",
	".pid",
	".lock",
	".pending-write",
	".tmp-lock",
];

export const EXCLUDED_EXTERNAL_TEMP_PREFIX_PATTERNS: readonly RegExp[] = [
	/^\/(?:private\/)?tmp\/claude-[^/]+(?:\/|$)/u,
	/^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/(?:T|C)(?:\/|$)/u,
];

// 已高度压缩或不可再压缩的扩展名：归档 v2 对它们一律 identity 直写，省去无意义 CPU 消耗。
export const INCOMPRESSIBLE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
	".zst",
	".zstd",
	".gz",
	".gzip",
	".br",
	".xz",
	".bz2",
	".lz4",
	".zip",
	".7z",
	".rar",
	".tgz",
	".png",
	".jpg",
	".jpeg",
	".webp",
	".avif",
	".gif",
	".heic",
	".ico",
	".pdf",
	".mp4",
	".mov",
	".webm",
	".mkv",
	".mp3",
	".m4a",
	".ogg",
	".flac",
	".woff",
	".woff2",
	".bundle",
	".pack",
	".dmg",
	".pkg",
]);

// 这些材料 blob 本身已经是压缩格式（git bundle 内含 zlib packfile），HTTP 层和归档层都不做二次压缩。
export const INCOMPRESSIBLE_MATERIAL_BLOB_KINDS: ReadonlySet<PeerTaskReleaseMaterialBlob["kind"]> = new Set([
	"git_bundle",
]);

function normalizePathToPosix(inputPath: string): string {
	return inputPath.replaceAll("\\", "/").replace(/\/+/gu, "/");
}

function splitPathSegments(normalizedPosixPath: string): string[] {
	return normalizedPosixPath.split("/").filter((segment) => segment.length > 0 && segment !== ".");
}

/**
 * 判定一个路径（相对路径或绝对路径）是否命中硬性负向排除策略。
 */
export function evaluateMigrationCoverageExclusion(
	targetPath: string,
	options: {
		excludeRebuildableDependencies?: boolean;
	} = {},
): MigrationExclusionDecision {
	const normalized = normalizePathToPosix(targetPath.trim());
	if (!normalized) {
		return { excluded: false, category: null, matchedRule: null };
	}

	for (const pattern of EXCLUDED_EXTERNAL_TEMP_PREFIX_PATTERNS) {
		if (pattern.test(normalized)) {
			return {
				excluded: true,
				category: "external_os_temp_and_harness_spill",
				matchedRule: pattern.source,
			};
		}
	}

	const segments = splitPathSegments(normalized);
	const fileName = segments.at(-1) ?? "";
	const lowerFileName = fileName.toLowerCase();
	const lowerExtension = extname(lowerFileName);

	for (const segment of segments) {
		if (EXCLUDED_CREDENTIAL_DIRECTORY_NAMES.has(segment)) {
			return {
				excluded: true,
				category: "credentials_and_secrets",
				matchedRule: `directory:${segment}`,
			};
		}
	}
	if (EXCLUDED_CREDENTIAL_FILE_NAMES.has(lowerFileName)) {
		return {
			excluded: true,
			category: "credentials_and_secrets",
			matchedRule: `file:${lowerFileName}`,
		};
	}
	if (isExcludedSecretEnvFileName(lowerFileName)) {
		return {
			excluded: true,
			category: "credentials_and_secrets",
			matchedRule: "env_file_pattern:.env*",
		};
	}
	if (lowerExtension && EXCLUDED_CREDENTIAL_FILE_EXTENSIONS.has(lowerExtension)) {
		return {
			excluded: true,
			category: "credentials_and_secrets",
			matchedRule: `extension:${lowerExtension}`,
		};
	}

	for (const segment of segments) {
		if (EXCLUDED_HOST_RUNTIME_TRANSIENT_DIRECTORY_NAMES.has(segment)) {
			return {
				excluded: true,
				category: "host_runtime_transient_and_locks",
				matchedRule: `directory:${segment}`,
			};
		}
	}
	if (!KNOWN_DEPENDENCY_LOCKFILE_NAMES.has(lowerFileName)) {
		for (const suffix of EXCLUDED_HOST_RUNTIME_TRANSIENT_SUFFIXES) {
			if (lowerFileName.endsWith(suffix)) {
				return {
					excluded: true,
					category: "host_runtime_transient_and_locks",
					matchedRule: `suffix:${suffix}`,
				};
			}
		}
	}

	if (options.excludeRebuildableDependencies !== false) {
		for (const segment of segments) {
			if (EXCLUDED_REBUILDABLE_DIRECTORY_NAMES.has(segment)) {
				return {
					excluded: true,
					category: "rebuildable_dependencies_and_build_caches",
					matchedRule: `directory:${segment}`,
				};
			}
		}
	}

	return { excluded: false, category: null, matchedRule: null };
}

export function isPathExcludedByMigrationCoveragePolicy(
	targetPath: string,
	options: { excludeRebuildableDependencies?: boolean } = {},
): boolean {
	return evaluateMigrationCoverageExclusion(targetPath, options).excluded;
}

export function isFilePathIncompressible(filePath: string): boolean {
	const lower = filePath.toLowerCase();
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tar.zst") || lower.endsWith(".tar.xz")) {
		return true;
	}
	const extension = extname(lower);
	return extension !== "" && INCOMPRESSIBLE_FILE_EXTENSIONS.has(extension);
}

export function isMaterialBlobKindIncompressible(kind: PeerTaskReleaseMaterialBlob["kind"]): boolean {
	return INCOMPRESSIBLE_MATERIAL_BLOB_KINDS.has(kind);
}

export interface MigrationCoverageExclusionPolicyDocument {
	schemaVersion: typeof MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION;
	credentialsAndSecrets: {
		directoryNames: string[];
		fileNames: string[];
		fileExtensions: string[];
		envFilePrefixRegexSource: string;
		knownSafeEnvTemplateFileNames: string[];
	};
	rebuildableDependenciesAndBuildCaches: {
		directoryNames: string[];
	};
	hostRuntimeTransientAndLocks: {
		directoryNames: string[];
		fileSuffixes: string[];
		knownDependencyLockfileNames: string[];
	};
	externalOsTempAndHarnessSpill: {
		pathRegexSources: string[];
	};
	incompressibleFileExtensions: string[];
	incompressibleMaterialBlobKinds: string[];
}

/**
 * 导出结构化规则清单，供外部云端实时增量备份或跨境中继工具直接消费，
 * 确保迁移与增量备份遵循同一份正负覆盖与免二次压缩契约。
 */
export function exportMigrationCoverageExclusionPolicyDocument(): MigrationCoverageExclusionPolicyDocument {
	return {
		schemaVersion: MIGRATION_COVERAGE_EXCLUSION_POLICY_SCHEMA_VERSION,
		credentialsAndSecrets: {
			directoryNames: [...EXCLUDED_CREDENTIAL_DIRECTORY_NAMES].sort(),
			fileNames: [...EXCLUDED_CREDENTIAL_FILE_NAMES].sort(),
			fileExtensions: [...EXCLUDED_CREDENTIAL_FILE_EXTENSIONS].sort(),
			envFilePrefixRegexSource: EXCLUDED_ENV_FILE_PREFIX_REGEX_SOURCE,
			knownSafeEnvTemplateFileNames: [...KNOWN_SAFE_ENV_TEMPLATE_FILE_NAMES].sort(),
		},
		rebuildableDependenciesAndBuildCaches: {
			directoryNames: [...EXCLUDED_REBUILDABLE_DIRECTORY_NAMES].sort(),
		},
		hostRuntimeTransientAndLocks: {
			directoryNames: [...EXCLUDED_HOST_RUNTIME_TRANSIENT_DIRECTORY_NAMES].sort(),
			fileSuffixes: [...EXCLUDED_HOST_RUNTIME_TRANSIENT_SUFFIXES].sort(),
			knownDependencyLockfileNames: [...KNOWN_DEPENDENCY_LOCKFILE_NAMES].sort(),
		},
		externalOsTempAndHarnessSpill: {
			pathRegexSources: EXCLUDED_EXTERNAL_TEMP_PREFIX_PATTERNS.map((pattern) => pattern.source),
		},
		incompressibleFileExtensions: [...INCOMPRESSIBLE_FILE_EXTENSIONS].sort(),
		incompressibleMaterialBlobKinds: [...INCOMPRESSIBLE_MATERIAL_BLOB_KINDS].sort(),
	};
}
