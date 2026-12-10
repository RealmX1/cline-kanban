import { describe, expect, it } from "vitest";
import {
	buildGrantUpgradeCliCommand,
	buildSafePeerPairCliCommand,
	buildSuggestedLocalIngressUrl,
	buildSuggestedPeerPairCliUrl,
	comparePeerPermissionLevels,
	describePeerReachabilityFailureReasonCode,
	formatTlsFingerprintShort,
	inferPeerIngressEndpointKindFromUrl,
	isPeerPermissionLevelUpgrade,
	isSafePeerGrantIdFormat,
	normalizeTlsFingerprintInput,
	parsePeerPairingCodeNonSecretPreview,
	quotePosixShellArgument,
} from "@/utils/peer-kanban-instance-access-presentation";

function encodeBase64UrlUtf8(input: string): string {
	const bytes = new TextEncoder().encode(input);
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

describe("peer-kanban-instance-access-presentation", () => {
	it("浏览器端 base64url 配对码预览支持中文设备名与固定指纹，且永不返回 accessToken", () => {
		const fingerprint = "ab".repeat(32);
		const secretToken = "s".repeat(48);
		const code = encodeBase64UrlUtf8(
			JSON.stringify({
				pairingCodeVersion: 1,
				owningPersistentKanbanInstanceId: "1eii4h8coplm",
				owningDisplayName: "客厅 M4 Mac mini",
				grantId: "grant-xyz",
				accessToken: secretToken,
				tlsCertificateSha256Fingerprint: fingerprint,
			}),
		);
		const parsed = parsePeerPairingCodeNonSecretPreview(code);
		expect(parsed).toEqual({
			ok: true,
			owningPersistentKanbanInstanceId: "1eii4h8coplm",
			owningDisplayName: "客厅 M4 Mac mini",
			grantId: "grant-xyz",
			tlsCertificateSha256Fingerprint: fingerprint,
		});
		expect("accessToken" in parsed).toBe(false);
		expect(JSON.stringify(parsed)).not.toContain(secretToken);
	});

	it("拒绝格式损坏、版本不支持或缺少令牌的配对码", () => {
		expect(parsePeerPairingCodeNonSecretPreview("")).toMatchObject({ ok: false });
		expect(parsePeerPairingCodeNonSecretPreview("not!base64")).toMatchObject({ ok: false });
		expect(
			parsePeerPairingCodeNonSecretPreview(
				encodeBase64UrlUtf8(
					JSON.stringify({
						pairingCodeVersion: 2,
						owningPersistentKanbanInstanceId: "1eii4h8coplm",
						owningDisplayName: "M4",
						grantId: "g1",
						accessToken: "a".repeat(40),
					}),
				),
			),
		).toMatchObject({ ok: false });
		expect(
			parsePeerPairingCodeNonSecretPreview(
				encodeBase64UrlUtf8(
					JSON.stringify({
						pairingCodeVersion: 1,
						owningPersistentKanbanInstanceId: "1eii4h8coplm",
						owningDisplayName: "M4",
						grantId: "g1",
						accessToken: "short",
					}),
				),
			),
		).toMatchObject({ ok: false });
	});

	it("按 URL 自动推断 endpointKind 与后端保持同口径", () => {
		expect(inferPeerIngressEndpointKindFromUrl("https://127.0.0.1:13611")).toBe("local_tunnel");
		expect(inferPeerIngressEndpointKindFromUrl("http://localhost:3611")).toBe("local_tunnel");
		expect(inferPeerIngressEndpointKindFromUrl("https://[::1]:13611")).toBe("local_tunnel");
		expect(inferPeerIngressEndpointKindFromUrl("https://100.96.53.77:3611")).toBe("tailnet_direct");
		expect(inferPeerIngressEndpointKindFromUrl("https://100.64.0.1:3611")).toBe("tailnet_direct");
		expect(inferPeerIngressEndpointKindFromUrl("https://100.128.0.1:3611")).toBe("direct_network");
		expect(inferPeerIngressEndpointKindFromUrl("https://192.168.1.50:3611")).toBe("direct_network");
		expect(inferPeerIngressEndpointKindFromUrl("not-a-url")).toBe("custom");
	});

	it("TLS 指纹归一化支持 SHA256: 前缀、大小写与冒号分隔", () => {
		const raw = `SHA256:${"AB:".repeat(31)}CD`;
		const normalized = normalizeTlsFingerprintInput(raw);
		expect(normalized).toBe(`${"ab".repeat(31)}cd`);
		expect(formatTlsFingerprintShort(normalized)).toBe("abababab…abababcd");
		expect(normalizeTlsFingerprintInput("deadbeef")).toBeNull();
	});

	it("F2: 安全 CLI 命令模板使用真实子命令 kanban instance peer add、始终走 --pairing-code-stdin 并对特殊参数做 POSIX 引号转义", () => {
		const command = buildSafePeerPairCliCommand({
			ingressBaseUrl: "https://127.0.0.1:13611",
			endpointLabel: "ZoroCloud 隧道",
		});
		expect(command).toMatch(/^kanban instance peer add /u);
		expect(command).toContain("--pairing-code-stdin");
		expect(command).toContain("--url https://127.0.0.1:13611");
		expect(command).toContain("--label 'ZoroCloud 隧道'");
		expect(command).not.toContain("--pairing-code ");
		expect(command).not.toContain("kanban instance pair ");

		// 含单引号与特殊字符的参数必须安全转义
		expect(quotePosixShellArgument("a'b; rm -rf /")).toBe("'a'\\''b; rm -rf /'");

		// 通配监听地址（0.0.0.0 / ::）与回环地址建议 URL 区分清晰
		expect(buildSuggestedLocalIngressUrl({ host: "0.0.0.0", port: 3611, tls: { mode: "self_signed" } })).toBe(
			"https://<本机可达IP或域名>:3611",
		);
		expect(buildSuggestedLocalIngressUrl({ host: "::", port: 3611, tls: { mode: "none" } })).toBe(
			"http://<本机可达IP或域名>:3611",
		);
		expect(buildSuggestedPeerPairCliUrl({ host: "127.0.0.1", port: 3611, tls: { mode: "self_signed" } })).toBe(
			"https://127.0.0.1:<来访端本地隧道端口>",
		);
		expect(buildSuggestedPeerPairCliUrl({ host: "100.96.53.77", port: 3611, tls: { mode: "self_signed" } })).toBe(
			"https://100.96.53.77:3611",
		);
	});

	it("F1: 远端返回的 grantId 必须通过白名单格式校验才生成权限升级 CLI 命令，阻断 shell 注入", () => {
		expect(isSafePeerGrantIdFormat("grant_abc-123.45")).toBe(true);
		expect(buildGrantUpgradeCliCommand("grant_abc-123.45", "act_as_user")).toBe(
			"kanban instance grant set-permission --grant-id grant_abc-123.45 --permission act_as_user",
		);
		expect(buildGrantUpgradeCliCommand("grant1; rm -rf /", "act_as_user")).toBeNull();
		expect(buildGrantUpgradeCliCommand("$(whoami)", "act_as_user")).toBeNull();
		expect(buildGrantUpgradeCliCommand("grant`id`", "operate")).toBeNull();
		expect(buildGrantUpgradeCliCommand("grant\nid", "operate")).toBeNull();
		expect(buildGrantUpgradeCliCommand("", "act_as_user")).toBeNull();
		expect(buildGrantUpgradeCliCommand(null, "act_as_user")).toBeNull();
	});

	it("权限档位升降级判定与故障归因字典覆盖完整", () => {
		expect(comparePeerPermissionLevels("read", "operate")).toBeLessThan(0);
		expect(isPeerPermissionLevelUpgrade("read", "act_as_user")).toBe(true);
		expect(isPeerPermissionLevelUpgrade("act_as_user", "operate")).toBe(false);
		expect(describePeerReachabilityFailureReasonCode("local_tunnel_port_not_listening")?.title).toContain("本地隧道");
		expect(describePeerReachabilityFailureReasonCode("tls_certificate_mismatch")?.severity).toBe("error");
	});
});
