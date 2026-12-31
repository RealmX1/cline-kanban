import type { PeerKanbanInstanceBacklogTaskCreationRequest } from "@/runtime/peer-kanban-instance-backlog-task-creation-query";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

// 在另一台设备的项目里建卡时的幂等键：所属实例按「grant + 键」去重。结果未确认时用户再点一次提交，
// 只要发出的内容没变就沿用同一个键，所属实例只会建出一张卡；内容改了就换新键，是另一张卡。
// 收到所属实例的明确答复（建成或拒绝）后忘掉这个键。
//
// 按「项目 + 内容指纹」分槽存：批量建卡时每张卡各有各的键，前面的卡建好、剩余列表缩短，后面待确认的卡也不换键。
// 存在 localStorage 里，同一个浏览器标签页刷新后也还在；但新建表单刷新后不会自动恢复，要逐字填出同样的内容才会命中。

const STORAGE_KEY_PREFIX = "task-editor-pending-peer-instance-creation:";
// 每个项目最多记这么多张待确认的卡：超出时丢最早的。
const MAXIMUM_REMEMBERED_KEYS_PER_PROJECT = 32;

interface RememberedIdempotencyKey {
	idempotencyKey: string;
	inputFingerprint: string;
}

// 只有本页仍打开的窗口占用幂等键。刷新后按目标项目及内容重新认领，
// 不靠远端指纹开空窗，也不要求从同一个来源项目重试。
const claimedByWindow = new Map<string, string>();
export function releasePeerCreationKeys(windowId: string) {
	for (const [key, owner] of claimedByWindow) if (owner === windowId) claimedByWindow.delete(key);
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

function isRememberedIdempotencyKey(value: unknown): value is RememberedIdempotencyKey {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as RememberedIdempotencyKey).idempotencyKey === "string" &&
		typeof (value as RememberedIdempotencyKey).inputFingerprint === "string"
	);
}

function readRemembered(storageKey: string): RememberedIdempotencyKey[] {
	try {
		const parsed = JSON.parse(localStorage.getItem(storageKey) ?? "null") as unknown;
		// 早先的版本每个项目只存一条。
		if (isRememberedIdempotencyKey(parsed)) return [parsed];
		return Array.isArray(parsed) ? parsed.filter(isRememberedIdempotencyKey) : [];
	} catch {
		return [];
	}
}

function writeRemembered(storageKey: string, entries: RememberedIdempotencyKey[]): void {
	if (entries.length === 0) localStorage.removeItem(storageKey);
	else localStorage.setItem(storageKey, JSON.stringify(entries.slice(-MAXIMUM_REMEMBERED_KEYS_PER_PROJECT)));
}

export function reuseOrIssuePeerKanbanInstanceCreationIdempotencyKey(
	qualifiedWorkspaceId: string,
	requested: PeerKanbanInstanceBacklogTaskCreationRequest["requested"],
	sessionId = "",
): { idempotencyKey: string; legacyFingerprint?: true } {
	const storageKey = storageKeyFor(qualifiedWorkspaceId);
	const inputFingerprint = fingerprintOf(JSON.stringify(requested));
	const remembered = readRemembered(storageKey);
	const candidates = remembered.filter(
		({ idempotencyKey }) => !claimedByWindow.has(idempotencyKey) || claimedByWindow.get(idempotencyKey) === sessionId,
	);
	const claim = (idempotencyKey: string) => {
		claimedByWindow.set(idempotencyKey, sessionId);
		return { idempotencyKey };
	};
	const matching = candidates.filter((entry) => entry.inputFingerprint === inputFingerprint);
	const reusable = matching.find((entry) => claimedByWindow.get(entry.idempotencyKey) === sessionId) ?? matching[0];
	if (reusable) return claim(reusable.idempotencyKey);
	// 旧页面把两个设置写在权限与 agentId 之间。仅用旧顺序匹配待确认键，不把设置重发给所属设备。
	if (remembered.length > 0) {
		const { agentId, modelId, worktreeMode, ...prefix } = requested;
		const legacyFingerprints = new Set<string>();
		for (const autoReviewEnabled of [false, true])
			for (const autoReviewMode of ["commit", "pr"]) {
				legacyFingerprints.add(
					fingerprintOf(
						JSON.stringify({ ...prefix, autoReviewEnabled, autoReviewMode, agentId, modelId, worktreeMode }),
					),
				);
			}
		const legacy = candidates.filter((entry) => legacyFingerprints.has(entry.inputFingerprint));
		if (legacy.length > 1)
			throw new Error("匹配到多份旧建卡请求，未重新提交。请先到所属设备核对，确需另建时请修改标题或正文。");
		if (legacy[0]) return { ...claim(legacy[0].idempotencyKey), legacyFingerprint: true };
	}
	const idempotencyKey = `web-ui-${createRandomUuidV4WithInsecureContextFallback()}`;
	writeRemembered(storageKey, [...remembered, { idempotencyKey, inputFingerprint }]);
	return claim(idempotencyKey);
}

export function forgetPeerKanbanInstanceCreationIdempotencyKey(qualifiedWorkspaceId: string, idempotencyKey: string) {
	claimedByWindow.delete(idempotencyKey);
	const storageKey = storageKeyFor(qualifiedWorkspaceId);
	writeRemembered(
		storageKey,
		readRemembered(storageKey).filter((entry) => entry.idempotencyKey !== idempotencyKey),
	);
}
