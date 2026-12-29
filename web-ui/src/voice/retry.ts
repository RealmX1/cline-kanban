// 失败时只在录音所在的浏览器和原输入框提供重试，不做后台上传。
export type Clip = {
	id: string;
	target: string;
	expires: number;
	audio: Blob;
	fromHistory?: boolean;
	archive?: boolean;
	provider?: "openvoice" | "openai";
};
export const lifetime = 24 * 3600 * 1000;
function store<T>(operation: (s: IDBObjectStore) => IDBRequest<T>) {
	return new Promise<T>((resolve, reject) => {
		const open = indexedDB.open("kanban.voice", 1);
		open.onupgradeneeded = () => {
			const clips = open.result.createObjectStore("clips", { keyPath: "id" });
			clips.createIndex("target", "target");
			clips.createIndex("expires", "expires");
		};
		open.onerror = () => reject(open.error);
		open.onsuccess = () => {
			const db = open.result;
			const tx = db.transaction("clips", "readwrite");
			let request: IDBRequest<T>;
			try {
				request = operation(tx.objectStore("clips"));
			} catch (e) {
				db.close();
				reject(e);
				return;
			}
			tx.oncomplete = () => resolve(request.result);
			tx.onabort = () => reject(tx.error);
			db.close();
		};
	});
}
export const saveClip = (clip: Clip) => store((s) => s.put(clip));
export const deleteClip = (id: string) => store((s) => s.delete(id));
export async function expireClips() {
	await store((s) => {
		const cursor = s.index("expires").openKeyCursor(IDBKeyRange.upperBound(Date.now()));
		cursor.onsuccess = () => {
			const row = cursor.result;
			if (row) {
				s.delete(row.primaryKey);
				row.continue();
			}
		};
		return cursor;
	});
}
export async function pendingClip(target: string) {
	const clips: Clip[] = await store((s) => s.index("target").getAll(target));
	return clips.sort((a, b) => a.expires - b.expires).find((c) => c.expires > Date.now());
}
export function encodeAudio(blob: Blob) {
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}
