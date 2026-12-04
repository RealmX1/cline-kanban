import { createHash } from "node:crypto";
import { cp, stat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { runtimeAuthoredVerificationDefinitionSchema } from "../../core/api-contract";
import { assertAuthoredVerificationDefinitionInputsRegisterable } from "../../deployment/authored-verification-definition-registration-guards";
import {
	listAuthoredVerificationDefinitions,
	upsertAuthoredVerificationDefinition,
} from "../../deployment/authored-verification-definitions";
import { ensureVerificationAssetsDir, getVerificationAssetsDir } from "../../deployment/verification-assets";
import { listRegularFilesUnderDirectory } from "../peer-task-native-conversation/portable-file-set-archive";
import type { PeerTaskSideStoreTransfer } from "./peer-task-side-store-transfer";

// 部署后验证：只迁「定义」与它的资产目录（脚本入口、fixture）。验证结论（verifiedAt、结案原因、待确认）属于来源的部署组，
// 永不导入，只能经本机的 Done 门禁重新产生（AGENTS.md 铁律）。
// - verificationId 由 claimId 与来源 id 推出（全局唯一，A→B→A 时不会撞上来源已迁出卡留着的那批定义）。
// - 本机已有这个 id 且就挂在这张卡上 = 重放，跳过：重新 upsert 会换注册号并取消正在执行的验证。
// - 带脚本的定义，入口文件必须随资产到了本机，否则不注册（注册了也只会在运行时才失败）。
// - 资产目录一律改成本机的规范目录；来源自定义的绝对路径不能带过来（清理会删到本机同名路径）。

const definitionsSnapshotSchema = z.object({ definitions: z.array(runtimeAuthoredVerificationDefinitionSchema) });

function derivePeerInstanceClaimVerificationId(claimId: string, sourceVerificationId: string): string {
	const hex = createHash("sha256").update(`${claimId}:${sourceVerificationId}`).digest("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

async function isRegularFile(path: string): Promise<boolean> {
	return await stat(path)
		.then((info) => info.isFile())
		.catch(() => false);
}

async function isDirectory(path: string): Promise<boolean> {
	return await stat(path)
		.then((info) => info.isDirectory())
		.catch(() => false);
}

export const peerTaskPostDeployVerificationDefinitionsTransfer: PeerTaskSideStoreTransfer = {
	storeName: "post_deploy_verification_definitions",
	storeDisplayName: "部署后验证定义",
	exportSnapshot: async (context) => {
		const nowIso = new Date().toISOString();
		const definitions = await listAuthoredVerificationDefinitions(
			{ workspaceId: context.sourceWorkspaceId, taskId: context.sourceTaskId },
			nowIso,
		);
		if (!definitions.length) return null;
		const files = [];
		for (const definition of definitions) {
			const assetsDirectoryPath = getVerificationAssetsDir(definition.verificationId);
			for (const relativePath of await listRegularFilesUnderDirectory(assetsDirectoryPath))
				files.push({
					sourcePath: join(assetsDirectoryPath, relativePath),
					relativePath: `${definition.verificationId}/${relativePath}`,
				});
		}
		return {
			storeMetadata: {
				definitions: definitions.map(
					({ authoredVerificationDefinitionRegistrationId: _registration, ...rest }) => rest,
				),
			},
			files,
		};
	},
	importSnapshot: async (context, snapshot) => {
		const { definitions } = definitionsSnapshotSchema.parse(snapshot.storeMetadata);
		// 与 register 入口同一道护栏：脚本入口必须留在资产目录内（来源是对端，按不可信输入处理）。
		assertAuthoredVerificationDefinitionInputsRegisterable(definitions);
		const nowIso = new Date(context.now).toISOString();
		const existingById = new Map(
			(await listAuthoredVerificationDefinitions({}, nowIso)).map((definition) => [
				definition.verificationId,
				definition,
			]),
		);
		const isOnTargetCard = (definition: { workspaceId: string; taskId: string } | undefined) =>
			definition?.workspaceId === context.targetWorkspaceId && definition.taskId === context.targetTaskId;
		const notices: string[] = [];
		for (const definition of definitions) {
			// id 一律由 claimId 推出：两次认领并发导入时不会争同一个 id（先查后写之间没有锁），
			// 同一次认领的重放得到同一个 id。
			const verificationId = derivePeerInstanceClaimVerificationId(context.claimId, definition.verificationId);
			const existing = existingById.get(verificationId);
			if (isOnTargetCard(existing)) continue;
			if (existing) {
				notices.push(`部署后验证「${definition.label}」没导入：本机另一张卡已占用它推出的验证 ID。`);
				continue;
			}
			const assetsDirectoryPath = await ensureVerificationAssetsDir(verificationId);
			const extractedAssets = snapshot.extractedFilesDirectoryPath
				? join(snapshot.extractedFilesDirectoryPath, definition.verificationId)
				: null;
			// 资产目录是这次认领独有的（id 由 claimId 推出），覆盖写：中断后的残留不会留下旧内容。
			if (extractedAssets && (await isDirectory(extractedAssets)))
				await cp(extractedAssets, assetsDirectoryPath, { recursive: true, force: true });
			if (definition.script && !(await isRegularFile(join(assetsDirectoryPath, definition.script.entrypoint)))) {
				notices.push(`部署后验证「${definition.label}」没导入：来源上它的脚本入口不在资产目录里。`);
				continue;
			}
			await upsertAuthoredVerificationDefinition(
				{
					...definition,
					verificationId,
					workspaceId: context.targetWorkspaceId,
					taskId: context.targetTaskId,
					cleanup: {
						...definition.cleanup,
						assetsDir: definition.cleanup.assetsDir === null ? null : assetsDirectoryPath,
					},
				},
				nowIso,
			);
		}
		return { notices };
	},
};
