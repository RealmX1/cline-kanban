import { readFile, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { lockedFileSystem } from "../fs/locked-file-system";
import { startPreparedLocalRedeployment } from "./local-redeployment-owned-execution";
import {
	assertLocalRedeploymentNotRevoked,
	canonicalizeLocalRedeploymentRequest,
	chooseBoundDeploymentValidationProfile,
	LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME,
	LocalRedeploymentIdentityMismatch,
	localRedeploymentRequestSchema,
	localRedeploymentSha256,
	prepareLocalRedeployment,
	readFrozenLocalRedeploymentRequest,
	readLocalRedeploymentJson,
	writeLocalRedeploymentJson,
} from "./local-redeployment-preparation";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const admissionSchema = z.strictObject({
	executionId: z.uuid(),
	requestSha256: digest,
	executorSha256: digest,
	preparerSha256: digest,
});
const admissionReceiptSchema = admissionSchema.extend({ admittedAtEpochMs: z.number().int().nonnegative() });

export async function admitAndStartLocalRedeployment(directory: string, raw: unknown, executorPath: string) {
	const request = await canonicalizeLocalRedeploymentRequest(localRedeploymentRequestSchema.parse(raw));
	if ((await realpath(request.deploymentNodeBinaryPath)) !== (await realpath(process.execPath)))
		throw new LocalRedeploymentIdentityMismatch("本次入口须使用绑定服务的 Node");
	const requestSha256 = localRedeploymentSha256(JSON.stringify(request));
	const [executorBytes, preparerBytes] = await Promise.all([
		readFile(executorPath),
		readFile(join(dirname(executorPath), LOCAL_REDEPLOYMENT_SOURCE_VALIDATION_PREPARER_FILENAME)),
	]);
	const binding = {
		executionId: request.executionId,
		requestSha256,
		executorSha256: localRedeploymentSha256(executorBytes),
		preparerSha256: localRedeploymentSha256(preparerBytes),
	};
	const validationProfile = await lockedFileSystem.withLock(
		{ path: join(directory, "redeployment-admission-single-flight") },
		async () => {
			const intentPath = join(directory, "redeployment-admission.json");
			const existingIntent = await readLocalRedeploymentJson(intentPath);
			if (
				existingIntent &&
				JSON.stringify(admissionSchema.strip().parse(admissionReceiptSchema.parse(existingIntent))) !==
					JSON.stringify(binding)
			)
				throw new LocalRedeploymentIdentityMismatch("同一部署入口目录已绑定不同请求或工具");
			assertLocalRedeploymentNotRevoked(directory);
			const frozenPresent =
				(await readLocalRedeploymentJson(join(directory, "frozen-redeployment-request.json"))) !== null;
			if (!existingIntent)
				await writeLocalRedeploymentJson(intentPath, { ...binding, admittedAtEpochMs: Date.now() });
			if (!frozenPresent)
				await prepareLocalRedeployment(directory, request, executorPath, { defaultToBackgroundValidation: true });
			const frozen = await readFrozenLocalRedeploymentRequest(directory);
			const effectiveRequest = chooseBoundDeploymentValidationProfile(
				request,
				frozen.owner !== null && frozen.request.sourceValidationProfile === "fast_then_background",
			);
			if (
				frozen.requestSha256 !== localRedeploymentSha256(JSON.stringify(effectiveRequest)) ||
				frozen.executorSha256 !== binding.executorSha256 ||
				frozen.sourceValidationPreparerSha256 !== binding.preparerSha256
			)
				throw new LocalRedeploymentIdentityMismatch("部署冻结材料与入口回执不匹配");
			return frozen.request.sourceValidationProfile ?? "full_before_publication";
		},
	);
	return { admission: binding, validationProfile, ...(await startPreparedLocalRedeployment(directory)) };
}
