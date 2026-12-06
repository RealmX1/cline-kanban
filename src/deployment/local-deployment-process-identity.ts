import { z } from "zod";

import { prepareDarwinProcessOriginalParentGenerationProbe } from "../task-command-execution/darwin-process-original-parent-generation-probe";
import {
	readProcessIdentity,
	readSystemBootIdentity,
} from "../task-command-execution/task-command-execution-supervisor";

export const localDeploymentNativeProcessIdentitySchema = z.strictObject({
	systemBootIdentity: z.string().min(1),
	nativeProcessGenerationIdentity: z.string().regex(/^(?:linux|darwin_unique_process_id):[1-9]\d*$/u),
});

export type LocalDeploymentNativeProcessIdentity = z.infer<typeof localDeploymentNativeProcessIdentitySchema>;

export const resolveLocalDeploymentDarwinNativeProbe = prepareDarwinProcessOriginalParentGenerationProbe;

export async function readLocalDeploymentNativeProcessIdentity(
	processId: number,
): Promise<LocalDeploymentNativeProcessIdentity | null> {
	if (!Number.isSafeInteger(processId) || processId < 1) return null;
	try {
		const [systemBootIdentity, nativeProbe] = await Promise.all([
			readSystemBootIdentity(),
			prepareDarwinProcessOriginalParentGenerationProbe(),
		]);
		const identity = await readProcessIdentity(processId, nativeProbe, true);
		const parsed = localDeploymentNativeProcessIdentitySchema.safeParse({
			systemBootIdentity,
			nativeProcessGenerationIdentity: identity?.nativeProcessGenerationIdentity,
		});
		return parsed.success ? parsed.data : null;
	} catch {
		return null;
	}
}

export function proveLocalDeploymentProcessChanged(
	previous: { processId: number; nativeIdentity?: LocalDeploymentNativeProcessIdentity },
	current: { processId: number; nativeIdentity?: LocalDeploymentNativeProcessIdentity },
): boolean {
	if (previous.processId !== current.processId) return true;
	return (
		previous.nativeIdentity !== undefined &&
		current.nativeIdentity !== undefined &&
		(previous.nativeIdentity.systemBootIdentity !== current.nativeIdentity.systemBootIdentity ||
			previous.nativeIdentity.nativeProcessGenerationIdentity !==
				current.nativeIdentity.nativeProcessGenerationIdentity)
	);
}
