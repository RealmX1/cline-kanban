import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { z } from "zod";

export class SyncError extends Error {}
export const repair = "本机同步记录缺失或已回退，请保留本机配置并重新配对";
export const upgrade = "同步格式不兼容，请先升级";
export const occupied = "配对码已被两台设备使用，不能加入第三台";
export const codeSchema = z
	.string()
	.regex(/^[A-Za-z0-9_-]{43}$/u)
	.refine((v) => Buffer.from(v, "base64url").toString("base64url") === v);
export function digest(bytes: string | Buffer) {
	return createHash("sha256").update(bytes).digest("hex");
}
export function derive(code: string, purpose: "data" | "local" | "filename" | "usage") {
	return createHmac("sha256", Buffer.from(code, "base64url")).update(`kanban/providers/v1/${purpose}`).digest();
}
export const slotSchema = z.enum(["a", "b"]);
export type Slot = z.infer<typeof slotSchema>;
export function relayName(code: string, slot: Slot) {
	return `${derive(code, "filename").toString("hex")}-${slot}.bin`;
}
const headerSchema = z.strictObject({
	kind: z.enum(["data", "local"]),
	version: z.literal(1),
	slot: slotSchema,
	device: z.uuid(),
	sequence: z.int().nonnegative(),
});
type Header = z.infer<typeof headerSchema>;
export function seal(code: string, header: Header, value: unknown) {
	const nonce = randomBytes(12);
	const aad = Buffer.from(JSON.stringify(header));
	const cipher = createCipheriv("aes-256-gcm", derive(code, header.kind), nonce, { authTagLength: 16 });
	cipher.setAAD(aad);
	const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
	return Buffer.concat([aad, Buffer.from("\n"), nonce, cipher.getAuthTag(), body]);
}

export function open(code: string, bytes: Buffer, kind: Header["kind"], slot?: Slot) {
	try {
		const end = bytes.subarray(0, 512).indexOf(10);
		if (end < 0 || bytes.length < end + 30) throw new Error();
		const aad = bytes.subarray(0, end);
		const raw = JSON.parse(aad.toString());
		if (Number.isSafeInteger(raw?.version) && raw.version > 1)
			throw new SyncError("无法识别文件版本，请核对升级需要或文件是否被篡改");
		const header = headerSchema.parse(raw);
		if (header.kind !== kind || (slot && slot !== header.slot)) throw new Error();
		const data = bytes.subarray(end + 1);
		const reader = createDecipheriv("aes-256-gcm", derive(code, kind), data.subarray(0, 12), { authTagLength: 16 });
		reader.setAAD(aad);
		reader.setAuthTag(data.subarray(12, 28));
		const body = Buffer.concat([reader.update(data.subarray(28)), reader.final()]);
		return { header, body: JSON.parse(body.toString()) as unknown };
	} catch (error) {
		if (error instanceof SyncError) throw error;
		throw new SyncError("文件不完整、配对码不匹配或认证失败");
	}
}
