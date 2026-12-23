import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

export const MAX_OBSERVATION_BYTES = 16 * 1024 * 1024;
export const operationId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u);
export const oid = z.string().regex(/^[0-9a-f]{40}$/u);
export const sha = z.string().regex(/^[0-9a-f]{64}$/u);
export const snapshot = z.strictObject({ base: oid, candidate: oid, tree: oid });

export function hash(bytes: Buffer | string) {
	return createHash("sha256").update(bytes).digest("hex");
}

export function artifactExists(path: string) {
	return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}
export function readArtifact(path: string, originalDigest?: string, limit = 1024 * 1024): unknown {
	if (realpathSync(path) !== path || !statSync(path).isFile() || statSync(path).size > limit)
		throw new Error("交回原件位置或大小异常");
	const bytes = readFileSync(path);
	if (originalDigest && hash(bytes) !== originalDigest) throw new Error("交回原件摘要不符");
	return JSON.parse(bytes.toString("utf8"));
}

export function assertActive(file: string, digest: string, pointer = "current.json") {
	if (readArtifact(join(dirname(file), pointer)) !== digest || artifactExists(`${file}.revoked`))
		throw new Error("交回上下文已撤销或过期，须先处置");
}

export function readOperation(dir: string, id: string, taskId: string, root: string, ref: string) {
	const state = z
		.object({
			operationId: z.literal(id),
			taskId: z.literal(taskId),
			sessionId: z.string().min(1),
			fixedBaseTip: z.string().optional(),
			handbackMode: z.string().optional(),
			failureAssessments: z.array(z.unknown()).optional(),
			worktree: z.literal(root),
			baseRef: z.literal("main"),
			environmentPreflight: z.object({ runtime: z.object({ executable: z.string().min(1) }).nullish() }).optional(),
			ownedBaseLock: z.unknown().optional(),
			landingIntent: z.unknown().optional(),
			publicIntent: ref === "refs/heads/main" ? z.undefined() : z.literal("AUTO_ROUTE_FROM_TOPOLOGY"),
			publicProtocol: ref === "refs/heads/main" ? z.undefined() : z.literal(`v1:${ref.split("/")[2]}`),
		})
		.parse(readArtifact(join(dir, id, "operation-state.json")));
	return state;
}

export function verifyOperation(dir: string, id: string, taskId: string, root: string, ref: string) {
	return readOperation(dir, id, taskId, root, ref).sessionId;
}
