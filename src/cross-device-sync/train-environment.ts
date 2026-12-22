import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { ValidationRuntimeEnvironment } from "../validation-cache/shared-validation-receipt-store";
import { digest } from "./public-first";

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const environmentSchema = z.strictObject({
	nodeVersion: z.string(),
	nodeModulesAbi: z.string(),
	rootLock: sha.nullable(),
	webLock: sha.nullable(),
	rootInstall: sha.nullable(),
	webInstall: sha.nullable(),
	native: sha.nullable(),
	browser: sha.nullable(),
	policy: sha.nullable(),
	rootKey: sha,
	webKey: sha,
});
export type Environment = z.infer<typeof environmentSchema>;
function fileHash(root: string, path: string) {
	try {
		return createHash("sha256")
			.update(readFileSync(join(root, path)))
			.digest("hex");
	} catch {
		return null;
	}
}

export function trainEnvironment(
	path: string,
	root: ValidationRuntimeEnvironment,
	web: ValidationRuntimeEnvironment,
): Environment {
	return {
		nodeVersion: root.nodeVersion,
		nodeModulesAbi: root.nodeModulesAbi,
		rootLock: root.rootLockfileSha256,
		webLock: web.webLockfileSha256,
		rootInstall: root.installedRootDependencyMetadataSha256,
		webInstall: web.installedWebDependencyMetadataSha256,
		native: fileHash(path, "node_modules/better-sqlite3/build/Release/better_sqlite3.node"),
		browser: fileHash(path, "web-ui/node_modules/playwright-core/browsers.json"),
		policy: fileHash(path, "test/mainline-test-train-policy.json"),
		rootKey: root.environmentKeySha256,
		webKey: web.environmentKeySha256,
	};
}

export function trainEnvironmentKey(environment: Environment) {
	return digest(JSON.stringify(environmentSchema.parse(environment)));
}
