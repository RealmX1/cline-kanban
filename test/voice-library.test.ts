import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { revisionSchema, withLibrary } from "../src/voice/library";
import { localVoiceModel, transcribeLocal } from "../src/voice/openvoice";

it("原声与标注按完整草稿键隔离，保留原文，撤销标注或删除后不再学习", async () => {
	const folder = await mkdtemp(join(tmpdir(), "voice-history-"));
	try {
		const wav = Buffer.from("test");
		const id = withLibrary((lib) => lib.save("a", wav, "openvoice", "local", "原话"), folder);
		const key = { target: "a", id };
		withLibrary((lib) => {
			expect(lib.audio(key)).toBe(wav.toString("base64"));
			expect(lib.audio({ target: "b", id })).toBeNull();
			expect(lib.list({ target: "b", search: "" })).toEqual([]);
			expect(lib.list({ target: "a", search: "" })).toEqual([expect.objectContaining({ id, inserted: 0 })]);
			expect(lib.markInserted(key)).toBe(true);
			expect(lib.revise({ ...key, revision: "新的 API", term: "API" })).toBe(true);
			expect(lib.terms()).toEqual(["API"]);
			expect(lib.list({ target: "a", search: "api" })).toEqual([
				expect.objectContaining({ original: "原话", inserted: 1, revision: "新的 API" }),
			]);
			expect(lib.revise({ ...key, revision: "新的 API", term: "" })).toBe(true);
			expect(lib.terms()).toEqual([]);
			expect(revisionSchema.safeParse({ ...key, revision: "hello", term: "<bad>" }).success).toBe(false);
			expect(lib.remove("b", [id])).toBe(0);
			const other = lib.save("a", wav, "openai", "cloud", "second");
			expect(lib.remove("a", [id, other])).toBe(2);
			expect(lib.audio(key)).toBeNull();
			const old = lib.save("a", wav, "openvoice", "local", "old");
			for (let i = 0; i < 24; i++) {
				const newer = lib.save("a", wav, "openvoice", "local", "new");
				lib.revise({ target: "a", id: newer, term: String(i), revision: String(i) });
			}
			lib.revise({ target: "a", id: old, term: "first", revision: "first" });
			expect(lib.terms()[0]).toBe("first");
			expect(lib.terms()).toHaveLength(24);
		}, folder);
		const db = new Database(join(folder, "voice", "history.sqlite"), { readonly: true });
		try {
			expect(db.prepare("SELECT 1 FROM waves WHERE id=?").get(id)).toBeUndefined();
		} finally {
			db.close();
		}
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});

it("本机只请求回环服务，使用实际模型与词表，失败不回退云端", async () => {
	const call = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ data: [{ id: "qwen-test" }] }))
		.mockResolvedValueOnce(Response.json({ text: "API 接入" }))
		.mockRejectedValue(new Error("offline"));
	vi.stubGlobal("fetch", call);
	try {
		expect(await localVoiceModel()).toBe("qwen-test");
		expect(await transcribeLocal(new Blob(["audio"]), ["API"], "qwen-test")).toEqual({ ok: true, text: "API 接入" });
		const request = call.mock.calls[1]?.[1];
		expect(request?.headers).toBeUndefined();
		const body = request?.body as FormData;
		expect(body.get("model")).toBe("qwen-test");
		expect(body.get("prompt")).toBe("API");
		expect(body.has("language")).toBe(false);
		expect(await localVoiceModel()).toBeNull();
		expect(call.mock.calls.map(([url]) => url)).toEqual([
			"http://127.0.0.1:8100/v1/models",
			"http://127.0.0.1:8100/v1/audio/transcriptions",
			"http://127.0.0.1:8100/v1/models",
		]);
	} finally {
		vi.unstubAllGlobals();
	}
});
