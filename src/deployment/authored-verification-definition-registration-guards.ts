import { isAbsolute, normalize, sep } from "node:path";
import type { RuntimeAuthoredVerificationDefinitionInput } from "../core/api-contract";

// register 入口的 entrypoint 静态护栏（与执行侧 verification-script-runner 的逃逸风险对称，把逃逸挡在注册入口）。
// 注册时资产目录可能尚不存在、entrypoint 文件通常还没写入（realpath 会 ENOENT），因此不做存在性检查，
// 只对规范化后的路径做静态判定：拒绝绝对路径，以及 normalize 后仍指向资产目录自身（"."）或逃逸出资产目录
// （".." / "../*" 前缀）的相对路径。
export function assertVerificationScriptEntrypointStaysInsideAssetsDir(label: string, entrypoint: string): void {
	const rejectEntrypoint = (reason: string): never => {
		throw new Error(`Verification "${label}" has an invalid script.entrypoint "${entrypoint}": ${reason}`);
	};
	if (entrypoint.trim().length === 0) {
		rejectEntrypoint("entrypoint must not be empty.");
	}
	if (isAbsolute(entrypoint)) {
		rejectEntrypoint(
			"entrypoint must be a relative path inside the verification assets directory, not an absolute path.",
		);
	}
	const normalized = normalize(entrypoint);
	if (normalized === "." || normalized === ".." || normalized.startsWith(`..${sep}`)) {
		rejectEntrypoint('entrypoint must stay inside the verification assets directory (no ".." escape).');
	}
}

// 整批 register 的前置校验（纯校验、零副作用）：任一定义非法即拒绝整条 register。
// 必须在 ensureVerificationAssetsDir / upsertAuthoredVerificationDefinition 之前对全部输入跑完，
// 避免「数组前段已持久化、后段抛错」留下难以发现和清理的部分注册。
export function assertAuthoredVerificationDefinitionInputsRegisterable(
	inputs: RuntimeAuthoredVerificationDefinitionInput[],
): void {
	for (const definitionInput of inputs) {
		// automated_script 型必须带 script（Failure Gate：没有脚本入口无法运行）。
		if (definitionInput.kind === "automated_script" && definitionInput.script === null) {
			throw new Error(`automated_script verification "${definitionInput.label}" must include a script entrypoint.`);
		}
		// 任何带 script 的定义都过 entrypoint 护栏（运行触发只看 script 非空、不看 kind，guided_manual 带 script 同样可被运行）。
		if (definitionInput.script !== null) {
			assertVerificationScriptEntrypointStaysInsideAssetsDir(
				definitionInput.label,
				definitionInput.script.entrypoint,
			);
		}
	}
}
