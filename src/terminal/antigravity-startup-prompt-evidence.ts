import { statSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { isAntigravityConversationId } from "./antigravity-terminal-status";

function readVarint(bytes: Buffer, offset: number): { next: number; value: number } | null {
	let value = 0;
	for (let index = 0; index < 10 && offset + index < bytes.length; index++) {
		const byte = bytes[offset + index];
		value += (byte & 127) * 2 ** (7 * index);
		if (byte < 128) return { next: offset + index + 1, value };
	}
	return null;
}

function readUniqueLengthDelimitedField(bytes: Buffer, fieldNumber: number): Buffer | null {
	let match: Buffer | null = null;
	let offset = 0;
	while (offset < bytes.length) {
		const tag = readVarint(bytes, offset);
		if (!tag || !Number.isSafeInteger(tag.value) || tag.value < 8) return null;
		const wireType = tag.value % 8;
		offset = tag.next;
		if (wireType === 0) {
			const field = readVarint(bytes, offset);
			if (!field) return null;
			offset = field.next;
			continue;
		}
		if (wireType === 1 || wireType === 5) {
			offset += wireType === 1 ? 8 : 4;
			if (offset > bytes.length) return null;
			continue;
		}
		if (wireType !== 2) return null;
		const length = readVarint(bytes, offset);
		if (!length || length.value > bytes.length - length.next) return null;
		offset = length.next + length.value;
		if (Math.floor(tag.value / 8) !== fieldNumber) continue;
		if (match !== null) return null;
		match = bytes.subarray(length.next, offset);
	}
	return match;
}

// agy 1.5.20 records the first completed USER_INPUT in steps[0], format 0.
// The protobuf payload carries the submitted string in field 19.2. Pin the
// observed layout and leave the delivery unconfirmed if the native store changes.
export function readAntigravityStartupPromptEvidence(input: {
	homeDirectory: string;
	conversationId: string;
	processSpawnedAtMs: number;
	expectedPrompt: string;
}): boolean {
	if (!isAntigravityConversationId(input.conversationId)) return false;
	const path = join(input.homeDirectory, ".gemini", "antigravity-cli", "conversations", `${input.conversationId}.db`);
	try {
		const metadata = statSync(path);
		if (!metadata.isFile() || Math.ceil(metadata.birthtimeMs) < input.processSpawnedAtMs) return false;
		const database = new Database(path, { readonly: true, fileMustExist: true, timeout: 0 });
		try {
			// Expanded `/plan` slash-command protocol (`<PLAN>`) adds ~4 KiB even to short prompts;
			// keep a generous bounded overhead ceiling so valid turn-0 records are never filtered out.
			const step = database
				.prepare(
					"SELECT step_payload FROM steps WHERE idx = 0 AND step_type = 14 AND status = 3 AND step_format = 0 AND length(step_payload) <= ?",
				)
				.pluck()
				.get(Buffer.byteLength(input.expectedPrompt, "utf8") * 3 + 16 * 1024);
			if (!Buffer.isBuffer(step)) return false;
			const userInput = readUniqueLengthDelimitedField(step, 19);
			if (!userInput) return false;
			const submitted = readUniqueLengthDelimitedField(userInput, 2);
			return (
				submitted?.equals(Buffer.from(input.expectedPrompt)) === true ||
				submitted?.equals(Buffer.from(`/plan ${input.expectedPrompt}`)) === true
			);
		} finally {
			database.close();
		}
	} catch {
		return false;
	}
}
