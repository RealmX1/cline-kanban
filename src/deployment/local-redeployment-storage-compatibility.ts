import { lstat, readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { fingerprintLocalDeploymentDistribution } from "./local-deployment-distribution-manifest";
import { localRedeploymentSha256 } from "./local-redeployment-preparation";

export const LOCAL_REDEPLOYMENT_STORAGE_CAPABILITIES_FILENAME = "local-redeployment-storage-capabilities.json";

export const localRedeploymentStorageFamilySchema = z.enum([
	"runtime_configuration",
	"workspace_authoritative_state",
	"pty_owner_and_sessions",
	"task_closure",
	"task_queue_and_execution",
	"deployment_registration_and_pdv",
	"relationship_ledger",
	"sqlite_runtime_state",
	"filesystem_write_locks",
]);

const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceCommit = z.string().regex(/^[a-f0-9]{40}$/u);
const absolutePath = z.string().refine(isAbsolute);
const version = z.string().min(1);
const workspaceId = z
	.string()
	.regex(/^[a-zA-Z0-9_.-]+$/u)
	.refine((id) => id !== "." && id !== "..");
const runtimeRelativePath = z
	.string()
	.refine(
		(path) =>
			path.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..") &&
			!/[\\:]/u.test(path) &&
			!path.includes("\0"),
	);

export const localRedeploymentMigrationWriteSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("workspace_snapshot"), workspaceId }),
	z.strictObject({ kind: z.literal("file"), relativePath: runtimeRelativePath }),
	z.strictObject({
		kind: z.literal("sqlite"),
		relativePath: runtimeRelativePath.refine((path) => /\.(?:sqlite|sqlite3|db)$/iu.test(path)),
	}),
]);
export type LocalRedeploymentMigrationWrite = z.infer<typeof localRedeploymentMigrationWriteSchema>;

const migrationSchema = z.strictObject({
	id: z.string().min(1),
	writeSet: z.array(localRedeploymentMigrationWriteSchema).min(1),
	recovery: z.strictObject({
		kind: z.enum(["protocol_rollback", "forward_recovery"]),
		procedureId: z.string().min(1),
	}),
});

export const localRedeploymentStorageCapabilitiesSchema = z.strictObject({
	schemaVersion: z.literal(1),
	sourceCommit,
	families: z.array(
		z.strictObject({
			family: localRedeploymentStorageFamilySchema,
			readableVersions: z.array(version).min(1),
			writtenVersions: z.array(version).min(1),
			startup: z.discriminatedUnion("kind", [
				z.strictObject({ kind: z.literal("compatible_writes_only") }),
				z.strictObject({ kind: z.literal("migration"), migration: migrationSchema }),
			]),
		}),
	),
});
type StorageCapabilities = z.infer<typeof localRedeploymentStorageCapabilitiesSchema>;

export const localRedeploymentStorageReleaseSchema = z.object({
	releaseId: z.string().min(1),
	sourceCommit,
	releaseDirectoryPath: absolutePath,
	distributionDirectoryPath: absolutePath,
	distributionSha256: sha256,
});
export type LocalRedeploymentStorageRelease = z.infer<typeof localRedeploymentStorageReleaseSchema>;

const target = z.strictObject({
	runtimeHomeDirectoryPath: absolutePath,
	runtimeHost: z.string().min(1),
	runtimePort: z.number().int().positive().max(65_535),
});
const nativeGeneration = z.strictObject({
	bootIdentity: z.string().min(1),
	processId: z.number().int().positive(),
	processGenerationIdentity: z.string().min(1),
});

const compatibilityBindingSchema = z.strictObject({
	target,
	previousRelease: localRedeploymentStorageReleaseSchema,
	candidateRelease: localRedeploymentStorageReleaseSchema,
	runtimeGeneration: nativeGeneration,
});
export type LocalRedeploymentStorageCompatibilityBinding = z.infer<typeof compatibilityBindingSchema>;

const writer = z.strictObject({
	releaseId: z.string().min(1),
	generation: nativeGeneration,
});
const writerInventorySourceSchema = z.enum([
	"runtime",
	"host_and_hooks",
	"cli_and_direct_writers",
	"shared_runtime_home",
]);
const writerInventorySourceEvidenceSchema = z.strictObject({
	source: writerInventorySourceSchema,
	admissionEvidenceSha256: sha256,
	// The native observer independently supplies these owner identities. Empty owners are
	// valid only with a positively observed closed or complete admission source.
	owners: z.array(
		writer.extend({
			executablePath: absolutePath,
			nativeIdentityEvidenceSha256: sha256,
			families: z.array(localRedeploymentStorageFamilySchema).min(1),
		}),
	),
});

export const localRedeploymentStorageWriterInventorySchema = z.strictObject({
	schemaVersion: z.literal(1),
	target,
	runtimeGeneration: nativeGeneration,
	sources: z.array(writerInventorySourceEvidenceSchema),
});
type WriterInventorySource = z.infer<typeof writerInventorySourceSchema>;
export type LocalRedeploymentStorageWriterSourceEvidence = z.infer<typeof writerInventorySourceEvidenceSchema>;
const verifiedWriterInventory = Symbol("verifiedLocalRedeploymentStorageWriters");
export type LocalRedeploymentObservedWriterInventory = {
	readonly [verifiedWriterInventory]: true;
	readonly sha256: string;
	readonly inventory: z.infer<typeof localRedeploymentStorageWriterInventorySchema>;
};

function canonicalWriterSource(source: LocalRedeploymentStorageWriterSourceEvidence) {
	const parsed = writerInventorySourceEvidenceSchema.parse(source);
	return {
		...parsed,
		owners: parsed.owners
			.map((owner) => ({ ...owner, families: [...new Set(owner.families)].sort() }))
			.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
	};
}

// Without a current unambiguous inventory from every write ingress, storage compatibility
// stays unknown. The reference is frozen by the caller and cannot supply its own live proof.
export async function readLocalRedeploymentStorageWriterInventory(input: {
	reference: { path: string; sha256: string };
	binding: LocalRedeploymentStorageCompatibilityBinding;
	observeNativeSource: (source: WriterInventorySource) => Promise<LocalRedeploymentStorageWriterSourceEvidence | null>;
}): Promise<LocalRedeploymentObservedWriterInventory | null> {
	const bytes = await readFile(input.reference.path);
	if (localRedeploymentSha256(bytes) !== input.reference.sha256) throw new Error("写入者库存原件与冻结摘要不匹配");
	const inventory = localRedeploymentStorageWriterInventorySchema.parse(JSON.parse(bytes.toString("utf8")));
	const binding = compatibilityBindingSchema.parse(input.binding);
	if (
		JSON.stringify(inventory.target) !== JSON.stringify(binding.target) ||
		JSON.stringify(inventory.runtimeGeneration) !== JSON.stringify(binding.runtimeGeneration)
	)
		return null;
	for (const source of writerInventorySourceSchema.options) {
		const matching = inventory.sources.filter((entry) => entry.source === source);
		const sealed = matching[0];
		const current = await input.observeNativeSource(source);
		if (
			matching.length !== 1 ||
			!sealed ||
			!current ||
			JSON.stringify(canonicalWriterSource(sealed)) !== JSON.stringify(canonicalWriterSource(current))
		)
			return null;
	}
	const runtimeSource = inventory.sources.find((entry) => entry.source === "runtime");
	if (
		!runtimeSource?.owners.some(
			(entry) =>
				entry.releaseId === binding.previousRelease.releaseId &&
				JSON.stringify(entry.generation) === JSON.stringify(binding.runtimeGeneration),
		)
	)
		return null;
	return { [verifiedWriterInventory]: true, sha256: input.reference.sha256, inventory };
}

export const localRedeploymentStorageCompatibilityEvidenceSchema = compatibilityBindingSchema.extend({
	schemaVersion: z.literal(1),
	previousCapabilitiesSha256: sha256,
	candidateCapabilitiesSha256: sha256,
	// An independent producer inventories the live writers. A matching digest of the currently
	// observed inventory is required in addition to the digest frozen at preparation time.
	writerInventoryPath: absolutePath,
	writerInventorySha256: sha256,
	families: z.array(
		z.strictObject({
			family: localRedeploymentStorageFamilySchema,
			observedVersions: z.array(version),
			minimumReadableVersion: version.nullable(),
			writers: z.array(writer),
			verifiedBy: z.enum(["protocol_fixture", "native_protocol_guard"]),
			verificationEvidenceSha256: sha256,
			result: z.enum(["bidirectional_passed", "migration_guard_passed"]),
		}),
	),
});
export type LocalRedeploymentStorageCompatibilityEvidence = z.infer<
	typeof localRedeploymentStorageCompatibilityEvidenceSchema
>;

const scopedMigrationSchema = migrationSchema.extend({ family: localRedeploymentStorageFamilySchema });
export type LocalRedeploymentScopedMigration = z.infer<typeof scopedMigrationSchema>;

const receiptBase = compatibilityBindingSchema.extend({
	schemaVersion: z.literal(1),
	executionId: z.uuid(),
	requestSha256: sha256,
	compatibilityEvidenceSha256: sha256,
	writerInventorySha256: sha256,
});
export const localRedeploymentStorageAdmissionReceiptSchema = z.discriminatedUnion("kind", [
	receiptBase.extend({ kind: z.literal("compatible") }),
	receiptBase.extend({ kind: z.literal("migration"), migrations: z.array(scopedMigrationSchema).min(1) }),
]);
export type LocalRedeploymentStorageAdmissionReceipt = z.infer<typeof localRedeploymentStorageAdmissionReceiptSchema>;

function identityDigest(value: LocalRedeploymentStorageCompatibilityBinding): string {
	return localRedeploymentSha256(
		JSON.stringify(
			compatibilityBindingSchema.parse({
				target: value.target,
				previousRelease: value.previousRelease,
				candidateRelease: value.candidateRelease,
				runtimeGeneration: value.runtimeGeneration,
			}),
		),
	);
}

async function readReleaseStorageCapabilities(release: LocalRedeploymentStorageRelease) {
	const path = join(release.distributionDirectoryPath, LOCAL_REDEPLOYMENT_STORAGE_CAPABILITIES_FILENAME);
	const metadata = await lstat(path).catch((error: unknown) => {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	});
	if (!metadata?.isFile()) return null;
	const bytes = await readFile(path);
	const measured = await fingerprintLocalDeploymentDistribution(release.distributionDirectoryPath);
	const digest = localRedeploymentSha256(bytes);
	if (
		measured.distributionDirectoryPath !== release.distributionDirectoryPath ||
		measured.candidateDistributionSha256 !== release.distributionSha256 ||
		!measured.files.some(
			(file) => file.relativeFilePath === LOCAL_REDEPLOYMENT_STORAGE_CAPABILITIES_FILENAME && file.sha256 === digest,
		)
	)
		return null;
	let content: unknown;
	try {
		content = JSON.parse(bytes.toString("utf8"));
	} catch (error) {
		if (error instanceof SyntaxError) return null;
		throw error;
	}
	const decoded = localRedeploymentStorageCapabilitiesSchema.safeParse(content);
	if (!decoded.success || release.sourceCommit !== decoded.data.sourceCommit) return null;
	return { capabilities: decoded.data, sha256: digest };
}

export async function readLocalRedeploymentStorageCompatibilityEvidence(input: { path: string; sha256: string }) {
	const bytes = await readFile(input.path);
	if (localRedeploymentSha256(bytes) !== input.sha256) throw new Error("部署兼容证据与冻结摘要不匹配");
	return localRedeploymentStorageCompatibilityEvidenceSchema.parse(JSON.parse(bytes.toString("utf8")));
}

function unsupportedVersions(
	old: StorageCapabilities["families"][number],
	next: StorageCapabilities["families"][number],
	observed: readonly string[],
) {
	return [
		...new Set([
			...observed.filter((item) => !old.readableVersions.includes(item) || !next.readableVersions.includes(item)),
			...old.writtenVersions.filter((item) => !next.readableVersions.includes(item)),
			...next.writtenVersions.filter((item) => !old.readableVersions.includes(item)),
		]),
	];
}

// This consumes an exact-pair attestation from a trusted producer. Neither release can
// grant the fast path with its own capability declaration or by leaving a family absent.
export async function assessLocalRedeploymentStorageCompatibility(input: {
	binding: LocalRedeploymentStorageCompatibilityBinding;
	executionId: string;
	requestSha256: string;
	trustedEvidence?: { path: string; sha256: string };
	observedWriterInventory?: LocalRedeploymentObservedWriterInventory | null;
}): Promise<LocalRedeploymentStorageAdmissionReceipt | { kind: "unknown"; reasons: string[] }> {
	const { trustedEvidence, observedWriterInventory } = input;
	if (!trustedEvidence || !observedWriterInventory?.[verifiedWriterInventory])
		return { kind: "unknown", reasons: ["缺少本次旧版、候选、活写入者的已核验兼容证据"] };
	const binding = compatibilityBindingSchema.parse(input.binding);
	const [previous, candidate, evidence] = await Promise.all([
		readReleaseStorageCapabilities(binding.previousRelease),
		readReleaseStorageCapabilities(binding.candidateRelease),
		readLocalRedeploymentStorageCompatibilityEvidence(trustedEvidence),
	]);
	if (!previous || !candidate)
		return { kind: "unknown", reasons: ["旧版或候选缺少固定于完整发布单元的显式存储能力清单"] };
	if (
		identityDigest(evidence) !== identityDigest(binding) ||
		evidence.previousCapabilitiesSha256 !== previous.sha256 ||
		evidence.candidateCapabilitiesSha256 !== candidate.sha256 ||
		evidence.writerInventorySha256 !== observedWriterInventory.sha256 ||
		JSON.stringify(observedWriterInventory.inventory.target) !== JSON.stringify(binding.target) ||
		JSON.stringify(observedWriterInventory.inventory.runtimeGeneration) !== JSON.stringify(binding.runtimeGeneration)
	)
		return { kind: "unknown", reasons: ["兼容证据与实例代际、发布单元、能力清单或现存写入者不匹配"] };

	const reasons: string[] = [];
	const migrations: LocalRedeploymentScopedMigration[] = [];
	for (const family of localRedeploymentStorageFamilySchema.options) {
		const previousEntries = previous.capabilities.families.filter((entry) => entry.family === family);
		const candidateEntries = candidate.capabilities.families.filter((entry) => entry.family === family);
		const observations = evidence.families.filter((entry) => entry.family === family);
		const old = previousEntries[0];
		const next = candidateEntries[0];
		const observed = observations[0];
		if (
			previousEntries.length !== 1 ||
			candidateEntries.length !== 1 ||
			observations.length !== 1 ||
			!old ||
			!next ||
			!observed
		) {
			reasons.push(`${family} 的能力或活观察缺失、重复`);
			continue;
		}
		const actualWriters = new Set(
			observedWriterInventory.inventory.sources.flatMap((source) =>
				source.owners
					.filter((owner) => owner.families.includes(family))
					.map((owner) =>
						JSON.stringify(
							writer.parse({
								releaseId: owner.releaseId,
								generation: owner.generation,
							}),
						),
					),
			),
		);
		const attestedWriters = new Set(observed.writers.map((entry) => JSON.stringify(entry)));
		if (
			attestedWriters.size !== observed.writers.length ||
			actualWriters.size !== attestedWriters.size ||
			observed.writers.some(
				(entry) =>
					entry.releaseId !== binding.previousRelease.releaseId || !actualWriters.has(JSON.stringify(entry)),
			)
		) {
			reasons.push(`${family} 存在未被此版本对证明覆盖的写入者`);
			continue;
		}
		const versions = observed.minimumReadableVersion
			? [...observed.observedVersions, observed.minimumReadableVersion]
			: observed.observedVersions;
		if (
			next.startup.kind === "migration" &&
			observed.result === "migration_guard_passed" &&
			observed.verifiedBy === "native_protocol_guard" &&
			versions.every((item) => old.readableVersions.includes(item) && next.readableVersions.includes(item)) &&
			old.writtenVersions.every((item) => next.readableVersions.includes(item))
		) {
			migrations.push({ family, ...next.startup.migration });
			continue;
		}
		if (
			next.startup.kind !== "compatible_writes_only" ||
			observed.result !== "bidirectional_passed" ||
			unsupportedVersions(old, next, versions).length > 0
		)
			reasons.push(`${family} 的现用格式和双方读写集合缺少双向兼容证明`);
	}
	if (reasons.length > 0) return { kind: "unknown", reasons };
	return localRedeploymentStorageAdmissionReceiptSchema.parse({
		...binding,
		schemaVersion: 1,
		executionId: input.executionId,
		requestSha256: input.requestSha256,
		compatibilityEvidenceSha256: trustedEvidence.sha256,
		writerInventorySha256: observedWriterInventory.sha256,
		...(migrations.length > 0 ? { kind: "migration", migrations } : { kind: "compatible" }),
	});
}
