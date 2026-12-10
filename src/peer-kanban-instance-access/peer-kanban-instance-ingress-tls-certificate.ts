import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	randomBytes,
	sign,
	X509Certificate,
} from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
	type PeerKanbanInstanceIngressTlsSettings,
	peerKanbanInstanceTlsCertificateSha256FingerprintSchema,
} from "../core/peer-kanban-instance-access-contract";
import { createPeerKanbanInstanceAccessJsonDocumentStore } from "./peer-kanban-instance-access-json-document-store";

// 对端入口端到端 TLS 证书管理：
// - self_signed 模式使用 Node 22 原生 node:crypto 生成 ECDSA P-256 X.509 v3 自签证书，零外部 CLI/npm 依赖；
// - 证书与私钥原子成对存放在 0600 JSON 文档里，杜绝轮换或并发生成时 cert/key 错配；
// - custom_files 模式读取管理员指定的 PEM 文件，并校验公私钥配对与有效期。

export interface LoadedPeerKanbanInstanceIngressTlsMaterial {
	certPem: string;
	keyPem: string;
	sha256Fingerprint: string;
}

const SELF_SIGNED_CERT_VALIDITY_YEARS = 10;
const SELF_SIGNED_CERT_RENEW_BEFORE_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

// ── 最小 ASN.1 DER 编码器（仅用于构造规范 X.509 v3 自签服务器证书） ────────────────────

function encodeDerLength(length: number): Buffer {
	if (length < 0x80) return Buffer.from([length]);
	const bytes: number[] = [];
	let remaining = length;
	while (remaining > 0) {
		bytes.unshift(remaining & 0xff);
		remaining >>= 8;
	}
	return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function encodeDerTag(tag: number, content: Buffer): Buffer {
	return Buffer.concat([Buffer.from([tag]), encodeDerLength(content.length), content]);
}

function encodeDerSequence(items: readonly Buffer[]): Buffer {
	return encodeDerTag(0x30, Buffer.concat(items));
}

function encodeDerSet(items: readonly Buffer[]): Buffer {
	return encodeDerTag(0x31, Buffer.concat(items));
}

function encodeDerExplicitContextTag(tagNumber: number, content: Buffer): Buffer {
	return encodeDerTag(0xa0 | tagNumber, content);
}

function encodeDerBoolean(value: boolean): Buffer {
	return encodeDerTag(0x01, Buffer.from([value ? 0xff : 0x00]));
}

function encodeDerPositiveInteger(rawBytes: Buffer): Buffer {
	// 去除前导 0x00，但若最高位为 1 必须补一个 0x00 表示非负整数。
	let start = 0;
	while (start < rawBytes.length - 1 && rawBytes[start] === 0x00) start += 1;
	const trimmed = rawBytes.subarray(start);
	const needsSignPadding = (trimmed[0] ?? 0) >= 0x80;
	return encodeDerTag(0x02, needsSignPadding ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed);
}

function encodeDerSmallNonNegativeInteger(value: number): Buffer {
	if (value === 0) return encodeDerTag(0x02, Buffer.from([0x00]));
	const bytes: number[] = [];
	let remaining = value;
	while (remaining > 0) {
		bytes.unshift(remaining & 0xff);
		remaining >>= 8;
	}
	return encodeDerPositiveInteger(Buffer.from(bytes));
}

function encodeDerBitString(data: Buffer, unusedBits = 0): Buffer {
	return encodeDerTag(0x03, Buffer.concat([Buffer.from([unusedBits]), data]));
}

function encodeDerOctetString(data: Buffer): Buffer {
	return encodeDerTag(0x04, data);
}

function encodeDerUtf8String(value: string): Buffer {
	return encodeDerTag(0x0c, Buffer.from(value, "utf8"));
}

function encodeDerObjectIdentifier(dottedOid: string): Buffer {
	const parts = dottedOid.split(".").map((part) => Number.parseInt(part, 10));
	const [first = 0, second = 0, ...rest] = parts;
	const encoded: number[] = [first * 40 + second];
	for (const arc of rest) {
		if (arc < 0x80) {
			encoded.push(arc);
			continue;
		}
		const chunks: number[] = [arc & 0x7f];
		let remaining = arc >> 7;
		while (remaining > 0) {
			chunks.unshift(0x80 | (remaining & 0x7f));
			remaining >>= 7;
		}
		encoded.push(...chunks);
	}
	return encodeDerTag(0x06, Buffer.from(encoded));
}

function formatTwoDigits(value: number): string {
	return String(value).padStart(2, "0");
}

function encodeDerX509Time(date: Date): Buffer {
	const year = date.getUTCFullYear();
	const month = formatTwoDigits(date.getUTCMonth() + 1);
	const day = formatTwoDigits(date.getUTCDate());
	const hour = formatTwoDigits(date.getUTCHours());
	const minute = formatTwoDigits(date.getUTCMinutes());
	const second = formatTwoDigits(date.getUTCSeconds());
	// RFC 5280 §4.1.2.5：2049 年及以前用 UTCTime（YYMMDDHHMMSSZ），2050 年起用 GeneralizedTime（YYYYMMDDHHMMSSZ）。
	if (year >= 1950 && year <= 2049) {
		const shortYear = formatTwoDigits(year % 100);
		return encodeDerTag(0x17, Buffer.from(`${shortYear}${month}${day}${hour}${minute}${second}Z`, "ascii"));
	}
	return encodeDerTag(
		0x18,
		Buffer.from(`${String(year).padStart(4, "0")}${month}${day}${hour}${minute}${second}Z`, "ascii"),
	);
}

function encodeX509Extension(oid: string, critical: boolean, valueDer: Buffer): Buffer {
	return encodeDerSequence([
		encodeDerObjectIdentifier(oid),
		...(critical ? [encodeDerBoolean(true)] : []),
		encodeDerOctetString(valueDer),
	]);
}

function encodeDerToPem(der: Buffer, label: string): string {
	const base64 = der.toString("base64");
	const lines = base64.match(/.{1,64}/gu) ?? [base64];
	return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

export function computeX509CertificateRawSha256Fingerprint(rawDer: Buffer): string {
	return createHash("sha256").update(rawDer).digest("hex");
}

export function computeX509CertificatePemSha256Fingerprint(certPem: string): string {
	const parsed = new X509Certificate(certPem);
	return computeX509CertificateRawSha256Fingerprint(parsed.raw);
}

// 验证 certPem 与 keyPem 是合法、匹配的一对证书和私钥，并按需校验当前时间位于有效期内。
function verifyCertificateAndPrivateKeyPair(
	certPem: string,
	keyPem: string,
	options: { checkValidityAtEpochMs?: number } = {},
): {
	x509: X509Certificate;
	sha256Fingerprint: string;
} {
	const x509 = new X509Certificate(certPem);
	const privateKey = createPrivateKey(keyPem);
	if (!x509.checkPrivateKey(privateKey)) {
		throw new Error("对端入口 TLS 证书与私钥不匹配。");
	}
	if (options.checkValidityAtEpochMs !== undefined) {
		const validFromMs = Date.parse(x509.validFrom);
		const validToMs = Date.parse(x509.validTo);
		if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs)) {
			throw new Error("对端入口 TLS 证书有效期无法解析。");
		}
		if (options.checkValidityAtEpochMs < validFromMs) {
			throw new Error(`对端入口 TLS 证书尚未生效（生效时间：${x509.validFrom}）。`);
		}
		if (options.checkValidityAtEpochMs > validToMs) {
			throw new Error(`对端入口 TLS 证书已过期（过期时间：${x509.validTo}）。`);
		}
	}
	return { x509, sha256Fingerprint: computeX509CertificateRawSha256Fingerprint(x509.raw) };
}

export function generateSelfSignedPeerIngressTlsMaterial(input: {
	persistentKanbanInstanceId: string;
	now?: Date;
	validityYears?: number;
}): LoadedPeerKanbanInstanceIngressTlsMaterial {
	const now = input.now ?? new Date();
	const validityYears = input.validityYears ?? SELF_SIGNED_CERT_VALIDITY_YEARS;
	const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	const spkiDer = publicKey.export({ format: "der", type: "spki" });
	const keyPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

	const serialBytes = randomBytes(16);
	// RFC 5280 要求序列号为正整数（最高位清零，避免 0）。
	serialBytes[0] = (serialBytes[0] ?? 1) & 0x7f;
	if (serialBytes.every((byte) => byte === 0)) serialBytes[serialBytes.length - 1] = 1;

	// OID 1.2.840.10045.4.3.2 = ecdsa-with-SHA256（RFC 5758 规定不带 NULL 参数）。
	const signatureAlgorithm = encodeDerSequence([encodeDerObjectIdentifier("1.2.840.10045.4.3.2")]);
	const commonName = `cline-kanban-peer-${input.persistentKanbanInstanceId}`;
	const distinguishedName = encodeDerSequence([
		encodeDerSet([encodeDerSequence([encodeDerObjectIdentifier("2.5.4.3"), encodeDerUtf8String(commonName)])]),
	]);

	// 提前 5 分钟生效以容忍两端轻微时钟偏差。
	const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
	const notAfter = new Date(now.getTime());
	notAfter.setUTCFullYear(notAfter.getUTCFullYear() + validityYears);

	// 规范 X.509 v3 扩展：非 CA 端实体（RFC 5280 §4.2.1.9 / X.690 DER 省略 DEFAULT FALSE，编码为空序列）+
	// digitalSignature + serverAuth + localhost/loopback SAN。
	const basicConstraints = encodeX509Extension("2.5.29.19", true, encodeDerSequence([]));
	const keyUsage = encodeX509Extension("2.5.29.15", true, encodeDerBitString(Buffer.from([0x80]), 7));
	const extendedKeyUsage = encodeX509Extension(
		"2.5.29.37",
		false,
		encodeDerSequence([encodeDerObjectIdentifier("1.3.6.1.5.5.7.3.1")]),
	);
	const subjectAltName = encodeX509Extension(
		"2.5.29.17",
		false,
		encodeDerSequence([
			encodeDerTag(0x82, Buffer.from("localhost", "ascii")),
			encodeDerTag(0x87, Buffer.from([127, 0, 0, 1])),
			encodeDerTag(0x87, Buffer.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1])),
		]),
	);

	const tbsCertificate = encodeDerSequence([
		encodeDerExplicitContextTag(0, encodeDerSmallNonNegativeInteger(2)), // v3
		encodeDerPositiveInteger(serialBytes),
		signatureAlgorithm,
		distinguishedName,
		encodeDerSequence([encodeDerX509Time(notBefore), encodeDerX509Time(notAfter)]),
		distinguishedName,
		spkiDer,
		encodeDerExplicitContextTag(3, encodeDerSequence([basicConstraints, keyUsage, extendedKeyUsage, subjectAltName])),
	]);

	const signatureDer = sign("sha256", tbsCertificate, privateKey);
	const certificateDer = encodeDerSequence([tbsCertificate, signatureAlgorithm, encodeDerBitString(signatureDer, 0)]);
	const certPem = encodeDerToPem(certificateDer, "CERTIFICATE");

	// 自检：必须被 Node X509Certificate 完整解析、公钥与私钥匹配、自签名验签通过。
	const { x509, sha256Fingerprint } = verifyCertificateAndPrivateKeyPair(certPem, keyPem);
	if (!x509.verify(createPublicKey(privateKey))) {
		throw new Error("生成的对端入口自签 TLS 证书未通过自签名校验。");
	}
	return { certPem, keyPem, sha256Fingerprint };
}

const persistedSelfSignedTlsMaterialSchema = z.object({
	schemaVersion: z.literal(1),
	material: z
		.object({
			persistentKanbanInstanceId: z.string().min(1),
			certPem: z.string().min(1),
			keyPem: z.string().min(1),
			sha256Fingerprint: peerKanbanInstanceTlsCertificateSha256FingerprintSchema,
			createdAtEpochMs: z.number(),
		})
		.nullable(),
});

const selfSignedTlsMaterialStore = createPeerKanbanInstanceAccessJsonDocumentStore({
	fileName: "ingress-tls-self-signed-material.json",
	schema: persistedSelfSignedTlsMaterialSchema,
	createDefault: () => ({ schemaVersion: 1 as const, material: null }),
	fileMode: 0o600,
});

function isPersistedSelfSignedMaterialStillUsable(
	material: NonNullable<z.infer<typeof persistedSelfSignedTlsMaterialSchema>["material"]>,
	expectedPersistentKanbanInstanceId: string,
	nowEpochMs: number,
): boolean {
	if (material.persistentKanbanInstanceId !== expectedPersistentKanbanInstanceId) return false;
	try {
		const { x509, sha256Fingerprint } = verifyCertificateAndPrivateKeyPair(material.certPem, material.keyPem);
		if (sha256Fingerprint !== material.sha256Fingerprint) return false;
		const validToMs = Date.parse(x509.validTo);
		if (!Number.isFinite(validToMs) || validToMs - nowEpochMs < SELF_SIGNED_CERT_RENEW_BEFORE_EXPIRY_MS) {
			return false;
		}
		return true;
	} catch {
		return false;
	}
}

export async function readOrCreateSelfSignedPeerIngressTlsMaterial(
	persistentKanbanInstanceId: string,
): Promise<LoadedPeerKanbanInstanceIngressTlsMaterial> {
	const nowEpochMs = Date.now();
	const cached = (await selfSignedTlsMaterialStore.read()).material;
	if (cached && isPersistedSelfSignedMaterialStillUsable(cached, persistentKanbanInstanceId, nowEpochMs)) {
		return {
			certPem: cached.certPem,
			keyPem: cached.keyPem,
			sha256Fingerprint: cached.sha256Fingerprint,
		};
	}
	return await selfSignedTlsMaterialStore.mutate((current) => {
		const insideLockNow = Date.now();
		if (
			current.material &&
			isPersistedSelfSignedMaterialStillUsable(current.material, persistentKanbanInstanceId, insideLockNow)
		) {
			return {
				document: null,
				result: {
					certPem: current.material.certPem,
					keyPem: current.material.keyPem,
					sha256Fingerprint: current.material.sha256Fingerprint,
				},
			};
		}
		const generated = generateSelfSignedPeerIngressTlsMaterial({
			persistentKanbanInstanceId,
			now: new Date(insideLockNow),
		});
		return {
			document: {
				schemaVersion: 1 as const,
				material: {
					persistentKanbanInstanceId,
					...generated,
					createdAtEpochMs: insideLockNow,
				},
			},
			result: generated,
		};
	});
}

export async function rotateSelfSignedPeerIngressTlsMaterial(
	persistentKanbanInstanceId: string,
): Promise<LoadedPeerKanbanInstanceIngressTlsMaterial> {
	return await selfSignedTlsMaterialStore.mutate(() => {
		const nowEpochMs = Date.now();
		const generated = generateSelfSignedPeerIngressTlsMaterial({
			persistentKanbanInstanceId,
			now: new Date(nowEpochMs),
		});
		return {
			document: {
				schemaVersion: 1 as const,
				material: {
					persistentKanbanInstanceId,
					...generated,
					createdAtEpochMs: nowEpochMs,
				},
			},
			result: generated,
		};
	});
}

export async function loadConfiguredPeerIngressTlsMaterial(
	tls: PeerKanbanInstanceIngressTlsSettings | undefined,
	persistentKanbanInstanceId: string,
): Promise<LoadedPeerKanbanInstanceIngressTlsMaterial | null> {
	if (!tls || tls.mode === "none") return null;
	if (tls.mode === "self_signed") {
		return await readOrCreateSelfSignedPeerIngressTlsMaterial(persistentKanbanInstanceId);
	}
	const [certPem, keyPem] = await Promise.all([readFile(tls.certFilePath, "utf8"), readFile(tls.keyFilePath, "utf8")]);
	const { sha256Fingerprint } = verifyCertificateAndPrivateKeyPair(certPem, keyPem, {
		checkValidityAtEpochMs: Date.now(),
	});
	return { certPem, keyPem, sha256Fingerprint };
}
