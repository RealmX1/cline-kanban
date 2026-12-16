import { describe, expect, it } from "vitest";
import {
	isRemotePeerPostDeployVerificationReadUnsupportedError,
	isRemotePeerPostDeployVerificationWorkspace,
	resolveClosureSuccessorWorkspaceIdForUi,
} from "./remote-peer-post-deploy-verification";

const PEER_A_WORKSPACE = "aaaaaaaaaaaa~cline-kanban";
const PEER_A_OTHER_WORKSPACE = "aaaaaaaaaaaa~other-repo";
const PEER_B_WORKSPACE = "bbbbbbbbbbbb~cline-kanban";

describe("remote-peer-post-deploy-verification", () => {
	it("识别远端限定项目 ID 与本机裸项目 ID（含非法 ~ 形态）", () => {
		expect(isRemotePeerPostDeployVerificationWorkspace(PEER_A_WORKSPACE)).toBe(true);
		expect(isRemotePeerPostDeployVerificationWorkspace("bad-peer~cline-kanban")).toBe(true);
		expect(isRemotePeerPostDeployVerificationWorkspace("cline-kanban")).toBe(false);
		expect(isRemotePeerPostDeployVerificationWorkspace(null)).toBe(false);
		expect(isRemotePeerPostDeployVerificationWorkspace(undefined)).toBe(false);
	});

	it("仅在远端项目命中旧对端/未开放 procedure 错误时判定为不支持，不误判权限不足或网络错误", () => {
		const legacyPeerForbidden = Object.assign(new Error("这个操作不对其他实例开放，请在所属实例上执行。"), {
			data: { code: "FORBIDDEN" },
		});
		const legacyLocalBadRequest = Object.assign(
			new Error(
				"这个功能暂不支持其他设备上的项目（deployment.getPostDeployVerificationWorkspaceOverview）；请在项目所属的设备上操作。",
			),
			{ data: { code: "BAD_REQUEST" } },
		);
		const insufficientPermission = Object.assign(
			new Error("所属实例授予的权限档位（read）不足以执行这个操作，需要 operate。"),
			{ data: { code: "FORBIDDEN" } },
		);
		const networkError = new Error("fetch failed");

		expect(isRemotePeerPostDeployVerificationReadUnsupportedError(PEER_A_WORKSPACE, legacyPeerForbidden)).toBe(true);
		expect(isRemotePeerPostDeployVerificationReadUnsupportedError(PEER_A_WORKSPACE, legacyLocalBadRequest)).toBe(
			true,
		);
		expect(
			isRemotePeerPostDeployVerificationReadUnsupportedError(
				PEER_A_WORKSPACE,
				"这个操作不对其他实例开放，请在所属实例上执行。",
			),
		).toBe(true);

		expect(isRemotePeerPostDeployVerificationReadUnsupportedError(PEER_A_WORKSPACE, insufficientPermission)).toBe(
			false,
		);
		expect(isRemotePeerPostDeployVerificationReadUnsupportedError(PEER_A_WORKSPACE, networkError)).toBe(false);
		expect(isRemotePeerPostDeployVerificationReadUnsupportedError("cline-kanban", legacyPeerForbidden)).toBe(false);
	});

	it("校验结案承接项目 ID 的同设备归属约束，对含 ~ 的非法限定 ID 失败关闭并与 CLI 口径一致", () => {
		expect(resolveClosureSuccessorWorkspaceIdForUi("", PEER_A_WORKSPACE)).toBe(PEER_A_WORKSPACE);
		expect(resolveClosureSuccessorWorkspaceIdForUi("   ", PEER_A_WORKSPACE)).toBe(PEER_A_WORKSPACE);
		expect(resolveClosureSuccessorWorkspaceIdForUi(PEER_A_OTHER_WORKSPACE, PEER_A_WORKSPACE)).toBe(
			PEER_A_OTHER_WORKSPACE,
		);
		// 远端任务填裸项目 ID 时自动限定到同一所属实例（与 CLI 保持一致）。
		expect(resolveClosureSuccessorWorkspaceIdForUi("other-repo", PEER_A_WORKSPACE)).toBe(PEER_A_OTHER_WORKSPACE);
		expect(() => resolveClosureSuccessorWorkspaceIdForUi(PEER_B_WORKSPACE, PEER_A_WORKSPACE)).toThrow(
			"同一台所属设备",
		);
		expect(() => resolveClosureSuccessorWorkspaceIdForUi("macbook-pro~other-repo", PEER_A_WORKSPACE)).toThrow(
			"同一台所属设备",
		);

		expect(resolveClosureSuccessorWorkspaceIdForUi("", "cline-kanban")).toBe("cline-kanban");
		expect(resolveClosureSuccessorWorkspaceIdForUi("other-repo", "cline-kanban")).toBe("other-repo");
		expect(() => resolveClosureSuccessorWorkspaceIdForUi(PEER_A_WORKSPACE, "cline-kanban")).toThrow(
			"不能指向其他设备上的项目",
		);
		// 含 ~ 但非 12 位合法实例 ID 同样失败关闭，不漏进底层跨实例转发层。
		expect(() => resolveClosureSuccessorWorkspaceIdForUi("macbook-pro~cline-kanban", "cline-kanban")).toThrow(
			"不能指向其他设备上的项目",
		);
	});
});
