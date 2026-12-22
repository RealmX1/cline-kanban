import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { PERSISTENT_KANBAN_INSTANCE_ID_PATTERN } from "../core/peer-kanban-instance-qualified-workspace-id";
import { getKanbanRuntimePort } from "../core/runtime-endpoint";
import { readPersistentKanbanInstanceIdentityIfAlreadyCreated } from "../peer-kanban-instance-access/persistent-kanban-instance-identity-store";
import { getRuntimeHomePath } from "../state/runtime-home-path";
import { parseDecisionReference } from "../user-intent-records/decision-ledger";
import { sha256Hex } from "../user-intent-records/utterance-index";
import { privateDirectory } from "./grant";

export const CHIEF_TRIAL_SCHEMA_VERSION = 1;
const target = z
	.object({
		workspaceId: z.string().regex(/^[a-z0-9-]{1,128}$/u),
		taskId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u),
		taskCreatedAt: z.number().int().positive(),
	})
	.strict();
const selection = z
	.object({
		version: z.literal(CHIEF_TRIAL_SCHEMA_VERSION),
		instanceId: z.string().regex(PERSISTENT_KANBAN_INSTANCE_ID_PATTERN),
		port: z.number().int().min(1).max(65535),
		creator: target,
		task: target,
		reference: z
			.string()
			.refine((value) => !!parseDecisionReference(value))
			.optional(),
	})
	.strict();
export type TrialSelection = z.infer<typeof selection>;
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const operation = z
	.object({
		selection,
		delegationId: z.string().uuid(),
		registeredAt: z.number().int().positive(),
		fingerprint: digest,
		title: z.string(),
		discussionId: z.string(),
		inputId: z.string(),
		basisText: z.string(),
		reference: z.string().nullable(),
		registerId: z.string().uuid(),
		startId: z.string().uuid(),
		phase: z.enum(["reserved", "running", "ending", "ended"]),
		pausedAt: z.number().int().positive().optional(),
		// 只保留签发事实。进程重建时，任何状态均不代表取得了主持权。
		approval: z.object({ actorHash: digest, previewHash: digest, at: z.number().int().positive() }),
	})
	.strict();
export type TrialOperation = z.infer<typeof operation>;

function privateFile(file: string) {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.uid !== process.getuid?.() ||
			(stat.mode & 0o077) !== 0 ||
			stat.size > 1_000_000
		)
			throw new Error("试用文件须由本人独享");
		return JSON.parse(readFileSync(fd, "utf8")) as unknown;
	} finally {
		closeSync(fd);
	}
}
function readChoice(file: string) {
	try {
		return selection.parse(privateFile(file));
	} catch {
		return null;
	}
}

/** 私有配置仅选卡。配置消失也必须能够结束已绑定的试用。 */
export async function findTrial() {
	const home = join(getRuntimeHomePath(), "chief-of-staff");
	const info = lstatSync(home, { throwIfNoEntry: false });
	if (!info?.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return;
	const identity = await readPersistentKanbanInstanceIdentityIfAlreadyCreated();
	if (!identity) return;
	const instanceId = identity.persistentKanbanInstanceId;
	const root = join(home, sha256Hex(instanceId));
	const file = join(home, "trial.json");
	const statePath = join(root, "control.json");
	const config = readChoice(file);

	if (!config && !lstatSync(root, { throwIfNoEntry: false })) return;
	privateDirectory(root);
	let prior: TrialOperation | null = null;
	let damaged = false;
	if (lstatSync(statePath, { throwIfNoEntry: false })) {
		try {
			prior = operation.parse(privateFile(statePath));
		} catch {
			damaged = true;
		}
	}
	// 上次已经归还时只接受新配置中的明确选择。异常记录原地保留，绝不自动重新签发。
	if (
		prior?.phase === "ended" &&
		config &&
		config.instanceId === instanceId &&
		config.port === getKanbanRuntimePort() &&
		JSON.stringify(prior.selection) !== JSON.stringify(config)
	) {
		renameSync(statePath, join(root, `${prior.delegationId}.ended.json`));
		prior = null;
	}
	const selected = prior?.selection ?? config;
	if (!selected || selected.instanceId !== instanceId || selected.port !== getKanbanRuntimePort()) return;
	return {
		damaged,
		archive: () => {
			if (existsSync(statePath)) renameSync(statePath, join(root, `${randomUUID()}.closed.json`));
		},
		root,
		selected,
		prior,
		matches: () => !damaged && JSON.stringify(readChoice(file)) === JSON.stringify(selected),
		save: (next: TrialOperation) => {
			const tmp = join(root, `${randomUUID()}.tmp`);
			const fd = openSync(tmp, "wx", 0o600);
			try {
				try {
					writeFileSync(fd, JSON.stringify(operation.parse(next)));
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				renameSync(tmp, statePath);
			} finally {
				if (existsSync(tmp)) unlinkSync(tmp);
			}
		},
	};
}
export type TrialStore = NonNullable<Awaited<ReturnType<typeof findTrial>>>;
