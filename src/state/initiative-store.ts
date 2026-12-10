import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
	type RuntimeInitiative,
	type RuntimeInitiativeArchiveRequest,
	type RuntimeInitiativeCreateRequest,
	type RuntimeInitiativeUpdateRequest,
	runtimeInitiativeSchema,
} from "../core/api-contract";
import { lockedFileSystem } from "../fs/locked-file-system";
import { createParsedPersistedJsonFileReadCache } from "./parsed-persisted-json-file-read-cache";
import { getRuntimeHomePath } from "./runtime-home-path";

const initiativeReadCache = createParsedPersistedJsonFileReadCache<RuntimeInitiative[]>();

export class InitiativeNotFoundError extends Error {}
export class InitiativeIdConflictError extends Error {}

const persistedInitiativeStoreSchema = z.object({
	version: z.literal(1),
	initiatives: z.array(runtimeInitiativeSchema),
});

function sortInitiatives(initiatives: readonly RuntimeInitiative[]): RuntimeInitiative[] {
	return [...initiatives].sort(
		(left, right) => right.updatedAt - left.updatedAt || left.initiativeId.localeCompare(right.initiativeId),
	);
}

export function createInitiativeStore(filePath: string, now: () => number = Date.now) {
	const readUnlocked = async (): Promise<RuntimeInitiative[]> => {
		let raw: string;
		try {
			raw = await readFile(filePath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
			throw error;
		}
		return sortInitiatives(persistedInitiativeStoreSchema.parse(JSON.parse(raw)).initiatives);
	};
	const mutate = async <T>(operation: (initiatives: RuntimeInitiative[]) => T | Promise<T>): Promise<T> =>
		await lockedFileSystem.withLock(
			{ path: dirname(filePath), type: "directory", lockfileName: ".initiatives.lock" },
			async () => operation(await readUnlocked()),
		);
	const write = async (initiatives: RuntimeInitiative[]): Promise<void> => {
		await lockedFileSystem.writeJsonFileAtomic(
			filePath,
			{ version: 1, initiatives: sortInitiatives(initiatives) },
			{
				lock: null,
			},
		);
		initiativeReadCache.forget(filePath);
	};
	return {
		list: async (): Promise<RuntimeInitiative[]> => await initiativeReadCache.read(filePath, readUnlocked),
		readById: async (initiativeId: string): Promise<RuntimeInitiative | null> =>
			(await readUnlocked()).find((initiative) => initiative.initiativeId === initiativeId) ?? null,
		create: async (input: RuntimeInitiativeCreateRequest): Promise<RuntimeInitiative> =>
			await mutate(async (initiatives) => {
				const initiativeId = input.initiativeId ?? randomUUID();
				const existing = initiatives.find((initiative) => initiative.initiativeId === initiativeId);
				const description = input.description?.trim() || null;
				if (existing) {
					if (existing.title === input.title.trim() && existing.description === description) return existing;
					throw new InitiativeIdConflictError("Initiative ID 已存在");
				}
				const createdAt = now();
				const initiative: RuntimeInitiative = {
					initiativeId,
					title: input.title.trim(),
					description,
					createdAt,
					updatedAt: createdAt,
					archivedAt: null,
				};
				await write([...initiatives, initiative]);
				return initiative;
			}),
		update: async (input: RuntimeInitiativeUpdateRequest): Promise<RuntimeInitiative> =>
			await mutate(async (initiatives) => {
				const existing = initiatives.find((initiative) => initiative.initiativeId === input.initiativeId);
				if (!existing) throw new InitiativeNotFoundError("Initiative 不存在");
				const title = input.title.trim();
				const description = input.description?.trim() || null;
				if (existing.title === title && existing.description === description) return existing;
				const updated: RuntimeInitiative = {
					...existing,
					title,
					description,
					updatedAt: Math.max(now(), existing.updatedAt + 1),
				};
				await write(
					initiatives.map((initiative) => (initiative.initiativeId === input.initiativeId ? updated : initiative)),
				);
				return updated;
			}),
		setArchived: async (input: RuntimeInitiativeArchiveRequest): Promise<RuntimeInitiative> =>
			await mutate(async (initiatives) => {
				const existing = initiatives.find((initiative) => initiative.initiativeId === input.initiativeId);
				if (!existing) throw new InitiativeNotFoundError("Initiative 不存在");
				const isArchived = existing.archivedAt !== null;
				if (isArchived === input.isArchived) return existing;
				const archivedAt = input.isArchived ? Math.max(now(), existing.updatedAt + 1) : null;
				const updated: RuntimeInitiative = {
					...existing,
					archivedAt,
					updatedAt: Math.max(now(), existing.updatedAt + 1),
				};
				await write(
					initiatives.map((initiative) => (initiative.initiativeId === input.initiativeId ? updated : initiative)),
				);
				return updated;
			}),
	};
}

function currentInitiativeStore() {
	return createInitiativeStore(join(getRuntimeHomePath(), "initiatives.json"));
}

export const initiativeStore = {
	list: () => currentInitiativeStore().list(),
	readById: (initiativeId: string) => currentInitiativeStore().readById(initiativeId),
	create: (input: RuntimeInitiativeCreateRequest) => currentInitiativeStore().create(input),
	update: (input: RuntimeInitiativeUpdateRequest) => currentInitiativeStore().update(input),
	setArchived: (input: RuntimeInitiativeArchiveRequest) => currentInitiativeStore().setArchived(input),
};
