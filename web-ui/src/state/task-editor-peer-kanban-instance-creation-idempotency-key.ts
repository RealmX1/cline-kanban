import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

// 在另一台设备的项目里建卡时的幂等键：所属实例按「grant + 键」去重。结果未确认时用户再点一次提交，
// 只要内容没变就沿用同一个键（刷新页面后也一样），所属实例只会建出一张卡；内容改了就换新键，是另一张卡。
// 收到所属实例的明确答复（建成或拒绝）后忘掉这个键。

const STORAGE_KEY_PREFIX = "task-editor-pending-peer-instance-creation:";

interface RememberedIdempotencyKey {
	idempotencyKey: string;
	inputFingerprint: string;
}

function storageKeyFor(qualifiedWorkspaceId: string): string {
	const ownerId = sessionStorage.getItem("reference-relation-modeling-browser-tab-identity") ?? "default";
	return `${STORAGE_KEY_PREFIX}${qualifiedWorkspaceId}:${ownerId}`;
}

// 输入可能很长：只存指纹（FNV-1a，判断「是不是同一份输入」够用）。
function fingerprintOf(input: string): string {
	let hash = 0x811c9dc5;
	for (let index = 0; index < input.length; index += 1) {
		hash ^= input.charCodeAt(index);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return `${input.length}:${hash.toString(16)}`;
}

function readRemembered(storageKey: string): RememberedIdempotencyKey | null {
	try {
		const parsed = JSON.parse(localStorage.getItem(storageKey) ?? "null") as RememberedIdempotencyKey | null;
		return parsed && typeof parsed.idempotencyKey === "string" && typeof parsed.inputFingerprint === "string"
			? parsed
			: null;
	} catch {
		return null;
	}
}

export function reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(
	qualifiedWorkspaceId: string,
	submittedInput: string,
): string {
	const storageKey = storageKeyFor(qualifiedWorkspaceId);
	const inputFingerprint = fingerprintOf(submittedInput);
	const remembered = readRemembered(storageKey);
	if (remembered?.inputFingerprint === inputFingerprint) return remembered.idempotencyKey;
	const idempotencyKey = `web-ui-${createRandomUuidV4WithInsecureContextFallback()}`;
	localStorage.setItem(storageKey, JSON.stringify({ idempotencyKey, inputFingerprint }));
	return idempotencyKey;
}

export function forgetPeerKanbanInstanceCreationIdempotencyKey(qualifiedWorkspaceId: string, idempotencyKey: string) {
	const storageKey = storageKeyFor(qualifiedWorkspaceId);
	if (readRemembered(storageKey)?.idempotencyKey === idempotencyKey) localStorage.removeItem(storageKey);
}
