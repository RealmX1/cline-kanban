import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { registerInstanceCommand, resolvePeerAddPairingCodeFromCliOptions } from "../../../src/commands/instance";
import {
	type BidirectionalGrantLocalAdapter,
	buildRemoteKanbanInvocationScript,
	buildSshCliArguments,
	buildUnidirectionalGrantDirectionalityMetadata,
	executePairBidirectional,
	executeSetBidirectionalPermission,
	inspectBidirectionalPeerGrantStatus,
	PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE,
	type RemoteKanbanSshCommandRunner,
	shouldUseInteractiveSshMode,
	validatePeerSshTarget,
	validateSafeGrantIdForRemoteCommand,
} from "../../../src/commands/instance-grant-directionality-and-bidirectional-setup";
import type {
	IssuedPeerKanbanInstanceAccessGrantSummary,
	LocalKanbanInstancePeerAccessOverviewResponse,
	PairedPeerKanbanInstanceSummary,
	PeerKanbanInstanceAccessPermissionLevel,
} from "../../../src/core/peer-kanban-instance-access-contract";

const execFileAsync = promisify(execFile);

function captureHelpText(args: string[]): string {
	const program = new Command();
	registerInstanceCommand(program);
	let target: Command = program;
	for (const segment of args) {
		const next = target.commands.find((candidate) => candidate.name() === segment);
		if (!next) throw new Error(`未找到子命令：${args.join(" ")}`);
		target = next;
	}
	let captured = "";
	target.configureOutput({
		writeOut: (str) => {
			captured += str;
		},
		writeErr: (str) => {
			captured += str;
		},
	});
	target.outputHelp();
	return captured;
}

function createFakeLocalAdapter(
	overrides: {
		localOverview?: Partial<LocalKanbanInstancePeerAccessOverviewResponse>;
		grants?: IssuedPeerKanbanInstanceAccessGrantSummary[];
		peers?: PairedPeerKanbanInstanceSummary[];
		peerCheckPermissionByPeerId?: Record<
			string,
			PeerKanbanInstanceAccessPermissionLevel | "unreachable" | "access_denied" | "peer_reported_error"
		>;
		peerCheckSettingsByPeerId?: Record<string, { acceptsNewTasks: boolean; releasesTasks: boolean }>;
		failLocalPairWithOwning?: Error;
	} = {},
) {
	const state = {
		overview: {
			identity: {
				persistentKanbanInstanceId: "1eii4h8coplm",
				displayName: "M2-Max MBP",
				createdAtEpochMs: 1000,
			},
			settings: {
				acceptsNewTasksFromPeerInstances: true,
				releasesTasksToPeerInstances: true,
				acceptsPeerFileTransfers: false,
				ingressListener: { host: "100.64.0.10", port: 3612 },
			},
			peerProtocolVersion: 1,
			kanbanRuntimeCodeVersion: "0.1.68",
			activeIngressListenerInThisRuntimeProcess: { host: "100.64.0.10", port: 3612 },
			warnings: [],
			...overrides.localOverview,
		} satisfies LocalKanbanInstancePeerAccessOverviewResponse,
		grants: [...(overrides.grants ?? [])],
		peers: [...(overrides.peers ?? [])],
		peerCheckPermissionByPeerId: { ...(overrides.peerCheckPermissionByPeerId ?? {}) },
		peerCheckSettingsByPeerId: { ...(overrides.peerCheckSettingsByPeerId ?? {}) },
	};

	const setGrantPermissionSpy = vi.fn(
		async (input: { grantId: string; permissionLevel: PeerKanbanInstanceAccessPermissionLevel }) => {
			const target = state.grants.find((grant) => grant.grantId === input.grantId);
			if (!target) throw new Error(`missing grant ${input.grantId}`);
			target.permissionLevel = input.permissionLevel;
			return { grant: { ...target } };
		},
	);
	const revokeGrantSpy = vi.fn(async (input: { grantId: string }) => {
		const target = state.grants.find((grant) => grant.grantId === input.grantId);
		if (!target) throw new Error(`missing grant ${input.grantId}`);
		target.revokedAtEpochMs = Date.now();
		return { grant: { ...target } };
	});
	const updateSettingsSpy = vi.fn(
		async (patch: { acceptsNewTasksFromPeerInstances?: boolean; releasesTasksToPeerInstances?: boolean }) => {
			if (patch.acceptsNewTasksFromPeerInstances !== undefined) {
				state.overview.settings.acceptsNewTasksFromPeerInstances = patch.acceptsNewTasksFromPeerInstances;
			}
			if (patch.releasesTasksToPeerInstances !== undefined) {
				state.overview.settings.releasesTasksToPeerInstances = patch.releasesTasksToPeerInstances;
			}
			return structuredClone(state.overview);
		},
	);
	let issueCounter = 0;
	const issueGrantSpy = vi.fn(
		async (input: { accessorDisplayName: string; permissionLevel: PeerKanbanInstanceAccessPermissionLevel }) => {
			issueCounter += 1;
			const grant: IssuedPeerKanbanInstanceAccessGrantSummary = {
				grantId: issueCounter === 1 ? "local-issued-grant-uuid" : `local-issued-grant-uuid-${issueCounter}`,
				accessorDisplayNameDeclaredAtIssue: input.accessorDisplayName,
				boundAccessorPersistentKanbanInstanceId: null,
				boundAccessorDisplayName: null,
				permissionLevel: input.permissionLevel,
				issuedAtEpochMs: 2000 + issueCounter,
				revokedAtEpochMs: null,
			};
			state.grants.push(grant);
			return { grant, pairingCode: `SECRET-LOCAL-PAIRING-CODE-${issueCounter}` };
		},
	);
	const pairWithOwningSpy = vi.fn(async (input: { ingressBaseUrl: string; pairingCode: string }) => {
		if (overrides.failLocalPairWithOwning) {
			throw overrides.failLocalPairWithOwning;
		}
		const peer: PairedPeerKanbanInstanceSummary = {
			persistentKanbanInstanceId: "kimqcvgglqm5",
			displayName: "M4 MM",
			ingressBaseUrl: input.ingressBaseUrl,
			grantId: "remote-issued-grant-uuid",
			addedAtEpochMs: 3000,
		};
		state.peers = state.peers.filter(
			(existing) => existing.persistentKanbanInstanceId !== peer.persistentKanbanInstanceId,
		);
		state.peers.push(peer);
		if (state.peerCheckPermissionByPeerId.kimqcvgglqm5 === "access_denied") {
			state.peerCheckPermissionByPeerId.kimqcvgglqm5 = "read";
		}
		const currentLevel = state.peerCheckPermissionByPeerId.kimqcvgglqm5;
		const resolvedLevel: PeerKanbanInstanceAccessPermissionLevel =
			currentLevel === "read" || currentLevel === "operate" || currentLevel === "act_as_user"
				? currentLevel
				: "read";
		return {
			peer,
			handshake: {
				owningPersistentKanbanInstanceId: "kimqcvgglqm5",
				owningDisplayName: "M4 MM",
				owningPeerProtocolVersion: 1,
				owningKanbanRuntimeCodeVersion: "0.1.68",
				grantId: peer.grantId,
				grantedPermissionLevel: resolvedLevel,
				acceptsNewTasksFromPeerInstances: state.peerCheckSettingsByPeerId.kimqcvgglqm5?.acceptsNewTasks ?? false,
				releasesTasksToPeerInstances: state.peerCheckSettingsByPeerId.kimqcvgglqm5?.releasesTasks ?? false,
				acceptsPeerFileTransfers: false,
			},
		};
	});

	const adapter: BidirectionalGrantLocalAdapter = {
		getLocalInstanceOverview: async () => structuredClone(state.overview),
		listGrants: async () => structuredClone(state.grants),
		listPairedPeers: async () => structuredClone(state.peers),
		checkPairedPeer: async (instance) => {
			const peer = state.peers.find(
				(candidate) => candidate.persistentKanbanInstanceId === instance || candidate.displayName === instance,
			);
			if (!peer) throw new Error(`peer not found: ${instance}`);
			const mode = state.peerCheckPermissionByPeerId[peer.persistentKanbanInstanceId] ?? "read";
			if (mode === "unreachable" || mode === "access_denied" || mode === "peer_reported_error") {
				return {
					peer,
					check: {
						reachable: false,
						failureKind: mode,
						message:
							mode === "access_denied"
								? "访问被拒绝"
								: mode === "peer_reported_error"
									? "对端身份不符"
									: "对端离线",
					},
				};
			}
			const settings = state.peerCheckSettingsByPeerId[peer.persistentKanbanInstanceId] ?? {
				acceptsNewTasks: false,
				releasesTasks: false,
			};
			return {
				peer,
				check: {
					reachable: true,
					compatibility: "compatible",
					kanbanRuntimeCodeVersionMatchesLocal: true,
					handshake: {
						owningPersistentKanbanInstanceId: peer.persistentKanbanInstanceId,
						owningDisplayName: peer.displayName,
						owningPeerProtocolVersion: 1,
						owningKanbanRuntimeCodeVersion: "0.1.68",
						grantId: peer.grantId,
						grantedPermissionLevel: mode,
						acceptsNewTasksFromPeerInstances: settings.acceptsNewTasks,
						releasesTasksToPeerInstances: settings.releasesTasks,
						acceptsPeerFileTransfers: false,
					},
				},
			};
		},
		issueGrant: issueGrantSpy,
		setGrantPermissionLevel: setGrantPermissionSpy,
		revokeGrant: revokeGrantSpy,
		pairWithOwningInstance: pairWithOwningSpy,
		updateLocalInstanceSettings: updateSettingsSpy,
	};

	return {
		adapter,
		state,
		spies: { setGrantPermissionSpy, revokeGrantSpy, updateSettingsSpy, issueGrantSpy, pairWithOwningSpy },
	};
}

describe("跨实例授权方向提示、Agent 二次确认规范与双向快捷入口", () => {
	it("所有跨实例授权 CLI 命令的 --help 都包含单向/双向说明与 Agent 二次确认规则", () => {
		const instanceHelp = captureHelpText(["instance"]);
		expect(instanceHelp).toContain("单向还是双向");
		expect(instanceHelp).toContain("谁授予谁权限");

		const grantHelp = captureHelpText(["instance", "grant"]);
		expect(grantHelp).toContain("set-permission");
		expect(grantHelp).toContain("set-bidirectional-permission");
		expect(grantHelp).toContain("pair-bidirectional");
		expect(grantHelp).toContain("status");

		for (const path of [
			["instance", "grant"],
			["instance", "grant", "status"],
			["instance", "grant", "issue"],
			["instance", "grant", "list"],
			["instance", "grant", "set-permission"],
			["instance", "grant", "set-bidirectional-permission"],
			["instance", "grant", "pair-bidirectional"],
		]) {
			const help = captureHelpText(path);
			expect(help, path.join(" ")).toContain("单向授权还是双向授权");
			expect(help, path.join(" ")).toContain("谁向谁授予该档位权限");
			expect(help, path.join(" ")).toContain("先向用户再次确认");
		}

		expect(captureHelpText(["instance", "peer", "add"])).toContain("--pairing-code-stdin");
		expect(captureHelpText(["instance", "grant", "set-bidirectional-permission"])).toContain("只读握手探测");
	});

	it("单向 grant 提示与双向建议命令对对端显示名使用单引号安全转义，避免 shell 展开 $(...)/$VAR", () => {
		const dangerousName = "M4 $(id) `uname` $HOME 'box'";
		const metadata = buildUnidirectionalGrantDirectionalityMetadata({
			action: "set_permission",
			localIdentity: { persistentKanbanInstanceId: "1eii4h8coplm", displayName: "M2-Max MBP" },
			grant: {
				grantId: "ef6f9904-3499-4c91-8734-89847e2d559f",
				accessorDisplayNameDeclaredAtIssue: dangerousName,
				boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
				boundAccessorDisplayName: dangerousName,
				permissionLevel: "act_as_user",
				issuedAtEpochMs: 1000,
				revokedAtEpochMs: null,
			},
			pairedPeers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: dangerousName,
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "b482e55e-8f97-4e86-9921-a2463ff995de",
					addedAtEpochMs: 1000,
				},
			],
		});
		expect(metadata.scope).toBe("unidirectional");
		expect(metadata.doesNotModifyReverseDirection).toBe(true);
		expect(metadata.reverseDirectionLocalRecord).toMatchObject({
			isPairedLocally: true,
			peerDisplayName: dangerousName,
			peerGrantId: "b482e55e-8f97-4e86-9921-a2463ff995de",
		});
		expect(metadata.reverseDirectionLocalRecord.note).toContain("'M4 $(id) `uname` $HOME '\\''box'\\'''");
		expect(metadata.reverseDirectionLocalRecord.note).not.toContain(`"${dangerousName}"`);
		expect(metadata.agentConfirmationGuidance).toBe(PEER_KANBAN_INSTANCE_GRANT_AGENT_CONFIRMATION_RULE);
	});

	it("grant status 准确识别对称、不对称、仅单向、access_denied 及离线状态", async () => {
		const { adapter } = createFakeLocalAdapter({
			grants: [
				{
					grantId: "local-to-m4",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "act_as_user",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
				{
					grantId: "local-to-wsb",
					accessorDisplayNameDeclaredAtIssue: "ws-b",
					boundAccessorPersistentKanbanInstanceId: "bbbbbbbbbbbb",
					boundAccessorDisplayName: "ws-b",
					permissionLevel: "operate",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
				{
					grantId: "local-to-offline",
					accessorDisplayNameDeclaredAtIssue: "offline-box",
					boundAccessorPersistentKanbanInstanceId: "cccccccccccc",
					boundAccessorDisplayName: "offline-box",
					permissionLevel: "read",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
				{
					grantId: "local-to-revoked",
					accessorDisplayNameDeclaredAtIssue: "revoked-box",
					boundAccessorPersistentKanbanInstanceId: "dddddddddddd",
					boundAccessorDisplayName: "revoked-box",
					permissionLevel: "operate",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "m4-to-local",
					addedAtEpochMs: 1000,
				},
				{
					persistentKanbanInstanceId: "cccccccccccc",
					displayName: "offline-box",
					ingressBaseUrl: "http://100.90.180.12:3611",
					grantId: "offline-to-local",
					addedAtEpochMs: 1000,
				},
				{
					persistentKanbanInstanceId: "dddddddddddd",
					displayName: "revoked-box",
					ingressBaseUrl: "http://100.90.180.13:3611",
					grantId: "revoked-to-local",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: {
				kimqcvgglqm5: "read",
				cccccccccccc: "unreachable",
				dddddddddddd: "access_denied",
			},
		});

		const status = await inspectBidirectionalPeerGrantStatus(adapter);
		const byId = Object.fromEntries(status.pairs.map((pair) => [pair.peerPersistentKanbanInstanceId, pair]));
		expect(byId.kimqcvgglqm5?.permissionSymmetry).toBe("asymmetric");
		expect(byId.bbbbbbbbbbbb?.permissionSymmetry).toBe("unidirectional_only");
		expect(byId.cccccccccccc?.permissionSymmetry).toBe("unknown_peer_unreachable");
		expect(byId.dddddddddddd?.permissionSymmetry).toBe("peer_access_denied");
	});

	it("set-bidirectional-permission 不带 --peer-ssh 时 fail-closed，且按 needsGrantChange 精确过滤两端手工命令", async () => {
		const { adapter, spies } = createFakeLocalAdapter({
			grants: [
				{
					grantId: "ef6f9904-3499-4c91-8734-89847e2d559f",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "act_as_user",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "b482e55e-8f97-4e86-9921-a2463ff995de",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "act_as_user" },
		});
		const remoteRunner = vi.fn();

		const result = await executeSetBidirectionalPermission(adapter, remoteRunner, {
			instance: "M4 MM",
			permissionLevel: "act_as_user",
		});
		expect(result.ok).toBe(false);
		expect(result.bidirectionalStatus).toBe("remote_admin_channel_required");
		if (result.bidirectionalStatus !== "remote_admin_channel_required") {
			throw new Error("expected remote_admin_channel_required");
		}
		expect(spies.setGrantPermissionSpy).not.toHaveBeenCalled();
		expect(remoteRunner).not.toHaveBeenCalled();
		expect(result.commands.manualLocalCommands).toEqual([]);
		expect(result.commands.manualPeerCommands).toEqual([]);
		expect(result.commands.oneStepViaSsh).toContain("--instance 'M4 MM'");
	});

	it("set-bidirectional-permission 复核校验请求开关且拒绝在握手失败时返回 ok:true", async () => {
		const { adapter, state } = createFakeLocalAdapter({
			grants: [
				{
					grantId: "local-grant-1",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "act_as_user",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "peer-grant-1",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
			peerCheckSettingsByPeerId: { kimqcvgglqm5: { acceptsNewTasks: false, releasesTasks: false } },
		});

		// 远端改权成功但开关握手仍返回 false：必须报 verification_mismatch (ok: false)。
		const staleSwitchRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: null,
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						peers: [
							{
								persistentKanbanInstanceId: "1eii4h8coplm",
								displayName: "M2-Max MBP",
								ingressBaseUrl: "http://100.64.0.10:3612",
								grantId: "local-grant-1",
								addedAtEpochMs: 1000,
							},
						],
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "check") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						check: {
							reachable: true,
							handshake: {
								grantedPermissionLevel: "act_as_user",
								acceptsNewTasksFromPeerInstances: true,
								releasesTasksToPeerInstances: true,
							},
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "grant") {
				state.peerCheckPermissionByPeerId.kimqcvgglqm5 = "act_as_user";
			}
			return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
		});
		const mismatch = await executeSetBidirectionalPermission(adapter, staleSwitchRunner, {
			instance: "M4 MM",
			permissionLevel: "act_as_user",
			peerSsh: "realmx@100.90.180.11",
			acceptsNewTasks: true,
		});
		expect(mismatch.ok).toBe(false);
		expect(mismatch.bidirectionalStatus).toBe("verification_mismatch");

		// 握手复核为 unreachable / access_denied 时，绝不返回 ok: true。
		const unreachableAfterRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: null,
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						peers: [
							{
								persistentKanbanInstanceId: "1eii4h8coplm",
								displayName: "M2-Max MBP",
								ingressBaseUrl: "http://100.64.0.10:3612",
								grantId: "local-grant-1",
								addedAtEpochMs: 1000,
							},
						],
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "check") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						check: { reachable: true, handshake: { grantedPermissionLevel: "operate" } },
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			state.peerCheckPermissionByPeerId.kimqcvgglqm5 = "access_denied";
			return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
		});
		const denied = await executeSetBidirectionalPermission(adapter, unreachableAfterRunner, {
			instance: "M4 MM",
			permissionLevel: "operate",
			peerSsh: "realmx@100.90.180.11",
		});
		expect(denied.ok).toBe(false);
		expect(denied.bidirectionalStatus).toBe("verification_access_denied");

		// 远端执行过 peer remove（peer list 无本机记录）时，写入前直接中止，绝不误改已弃用 grant。
		const remoteRemovedPeerFixture = createFakeLocalAdapter({
			grants: [
				{
					grantId: "orphaned-local-grant",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "read",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "peer-grant-active",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
		});
		const removedPeerRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: null,
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			return { ok: true, parsedJson: { ok: true, peers: [] }, stdout: "", stderr: "", exitCode: 0 };
		});
		await expect(
			executeSetBidirectionalPermission(remoteRemovedPeerFixture.adapter, removedPeerRunner, {
				instance: "M4 MM",
				permissionLevel: "act_as_user",
				peerSsh: "realmx@100.90.180.11",
			}),
		).rejects.toThrow("没有保存本机");
		expect(remoteRemovedPeerFixture.spies.setGrantPermissionSpy).not.toHaveBeenCalled();
	});

	it("set-bidirectional-permission 处理 SSH 超时未确认、本机开关写入失败及远端 settings 失败的精确部分回执", async () => {
		// 1) SSH 超时抛出异常时，仍产出结构化 partial_local_applied_remote_failed、标记远端未确认并附带两端回滚命令。
		const timeoutFixture = createFakeLocalAdapter({
			grants: [
				{
					grantId: "local-grant-1",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "read",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "peer-grant-1",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
		});
		const timeoutRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: null,
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						peers: [
							{
								persistentKanbanInstanceId: "1eii4h8coplm",
								displayName: "M2-Max MBP",
								ingressBaseUrl: "http://100.64.0.10:3612",
								grantId: "local-grant-1",
								addedAtEpochMs: 1000,
							},
						],
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			throw new Error("通过 SSH 执行远端 kanban 命令超时（25 秒）。");
		});
		const timeoutResult = await executeSetBidirectionalPermission(timeoutFixture.adapter, timeoutRunner, {
			instance: "M4 MM",
			permissionLevel: "act_as_user",
			peerSsh: "realmx@100.90.180.11",
		});
		expect(timeoutResult.ok).toBe(false);
		expect(timeoutResult.bidirectionalStatus).toBe("partial_local_applied_remote_failed");
		if (timeoutResult.bidirectionalStatus !== "partial_local_applied_remote_failed") {
			throw new Error("expected partial_local_applied_remote_failed");
		}
		expect(timeoutResult.peerToLocal.grantOutcome).toBe("unconfirmed_may_have_applied");
		expect(timeoutResult.remediation.rollbackLocalCommands[0]).toContain("'local-grant-1' --permission read");
		expect(timeoutResult.remediation.rollbackRemoteCommands).toEqual([
			"kanban instance grant set-permission --grant-id 'peer-grant-1' --permission read",
		]);

		// 1b) 本机 grant 改权成功但本机 settings 写入失败：不裸抛异常，返回本机回滚命令。
		const localSettingsFailFixture = createFakeLocalAdapter({
			grants: [
				{
					grantId: "local-grant-1b",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "read",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "peer-grant-1b",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
		});
		localSettingsFailFixture.spies.updateSettingsSpy.mockRejectedValueOnce(new Error("local disk full"));
		const localSettingsFailRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: null,
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			return {
				ok: true,
				parsedJson: {
					ok: true,
					peers: [
						{
							persistentKanbanInstanceId: "1eii4h8coplm",
							displayName: "M2-Max MBP",
							ingressBaseUrl: "http://100.64.0.10:3612",
							grantId: "local-grant-1b",
							addedAtEpochMs: 1000,
						},
					],
				},
				stdout: "",
				stderr: "",
				exitCode: 0,
			};
		});
		const localSettingsFail = await executeSetBidirectionalPermission(
			localSettingsFailFixture.adapter,
			localSettingsFailRunner,
			{
				instance: "M4 MM",
				permissionLevel: "operate",
				peerSsh: "realmx@100.90.180.11",
				acceptsNewTasks: false,
			},
		);
		expect(localSettingsFail.ok).toBe(false);
		expect(localSettingsFail.bidirectionalStatus).toBe("partial_local_applied_remote_failed");
		if (localSettingsFail.bidirectionalStatus !== "partial_local_applied_remote_failed") {
			throw new Error("expected partial_local_applied_remote_failed");
		}
		expect(localSettingsFail.remediation.rollbackLocalCommands).toEqual([
			"kanban instance grant set-permission --grant-id 'local-grant-1b' --permission read",
		]);

		// 2) 远端 grant 改权成功但远端 settings 失败：如实报告 peerToLocal.grantApplied=true 且不漏远端回滚提示。
		const settingsFailFixture = createFakeLocalAdapter({
			grants: [
				{
					grantId: "local-grant-2",
					accessorDisplayNameDeclaredAtIssue: "M4 MM",
					boundAccessorPersistentKanbanInstanceId: "kimqcvgglqm5",
					boundAccessorDisplayName: "M4 MM",
					permissionLevel: "read",
					issuedAtEpochMs: 1000,
					revokedAtEpochMs: null,
				},
			],
			peers: [
				{
					persistentKanbanInstanceId: "kimqcvgglqm5",
					displayName: "M4 MM",
					ingressBaseUrl: "http://100.90.180.11:3611",
					grantId: "peer-grant-2",
					addedAtEpochMs: 1000,
				},
			],
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
		});
		const settingsFailRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: null,
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						peers: [
							{
								persistentKanbanInstanceId: "1eii4h8coplm",
								displayName: "M2-Max MBP",
								ingressBaseUrl: "http://100.64.0.10:3612",
								grantId: "local-grant-2",
								addedAtEpochMs: 1000,
							},
						],
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "grant") {
				return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
			}
			return {
				ok: false,
				parsedJson: { ok: false, error: "settings write failed" },
				stdout: "",
				stderr: "",
				exitCode: 1,
			};
		});
		const settingsFail = await executeSetBidirectionalPermission(settingsFailFixture.adapter, settingsFailRunner, {
			instance: "M4 MM",
			permissionLevel: "operate",
			peerSsh: "realmx@100.90.180.11",
			acceptsNewTasks: true,
		});
		expect(settingsFail.ok).toBe(false);
		if (settingsFail.bidirectionalStatus !== "partial_local_applied_remote_failed") {
			throw new Error("expected partial_local_applied_remote_failed");
		}
		expect(settingsFail.peerToLocal.grantApplied).toBe(true);
		expect(settingsFail.peerToLocal.settingsApplied).toBe(false);
		expect(settingsFail.remediation.retryRemoteCommands).toEqual([
			"kanban instance settings --accepts-new-tasks true",
		]);
		expect(settingsFail.remediation.rollbackRemoteCommands).toEqual([
			"kanban instance grant set-permission --grant-id 'peer-grant-2' --permission read",
		]);
	});

	it("pair-bidirectional 先签 read 握手核验后再升档、失败自动 revoke，并能修复远端 peer remove / 撤权后的单边残缺", async () => {
		const { adapter, state, spies } = createFakeLocalAdapter({
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
		});
		const remoteCalls: Array<{ args: readonly string[]; stdinText?: string }> = [];
		let remotePeersList: PairedPeerKanbanInstanceSummary[] = [];
		const pairRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			remoteCalls.push({ args: input.args, stdinText: input.stdinText });
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: { host: "100.90.180.11", port: 3611 },
						},
						activeIngressListenerInThisRuntimeProcess: { host: "100.90.180.11", port: 3611 },
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return { ok: true, parsedJson: { ok: true, peers: remotePeersList }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "peer" && input.args[2] === "add") {
				const issued = state.grants.at(-1);
				if (issued) {
					issued.boundAccessorPersistentKanbanInstanceId = "kimqcvgglqm5";
					issued.boundAccessorDisplayName = "M4 MM";
					remotePeersList = [
						{
							persistentKanbanInstanceId: "1eii4h8coplm",
							displayName: "M2-Max MBP",
							ingressBaseUrl: "http://100.64.0.10:3612",
							grantId: issued.grantId,
							addedAtEpochMs: 4000,
						},
					];
				}
				return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "grant" && input.args[2] === "issue") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						grant: { grantId: "remote-issued-grant-uuid" },
						pairingCode: "SECRET-REMOTE-PAIRING-CODE",
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "grant" && input.args[2] === "set-permission") {
				state.peerCheckPermissionByPeerId.kimqcvgglqm5 = input.args[6] as PeerKanbanInstanceAccessPermissionLevel;
				return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "peer" && input.args[2] === "check") {
				const localGrant = state.grants.find((g) => g.grantId === remotePeersList[0]?.grantId);
				return {
					ok: true,
					parsedJson: {
						ok: true,
						check: {
							reachable: true,
							handshake: {
								grantedPermissionLevel: localGrant?.permissionLevel ?? "read",
								acceptsNewTasksFromPeerInstances: state.overview.settings.acceptsNewTasksFromPeerInstances,
								releasesTasksToPeerInstances: state.overview.settings.releasesTasksToPeerInstances,
							},
						},
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			throw new Error(`unexpected args: ${input.args.join(" ")}`);
		});

		const paired = await executePairBidirectional(adapter, pairRunner, {
			peerSsh: "realmx@100.90.180.11",
			permissionLevel: "act_as_user",
		});
		expect(paired.ok).toBe(true);
		// 初始签发均为最低档 read，握手成功后再升至 act_as_user。
		expect(spies.issueGrantSpy).toHaveBeenCalledWith({ accessorDisplayName: "M4 MM", permissionLevel: "read" });
		expect(spies.setGrantPermissionSpy).toHaveBeenCalledWith({
			grantId: "local-issued-grant-uuid",
			permissionLevel: "act_as_user",
		});
		const remoteIssueCall = remoteCalls.find((c) => c.args[1] === "grant" && c.args[2] === "issue");
		expect(remoteIssueCall?.args).toContain("read");
		const peerAddCall = remoteCalls.find((c) => c.args[1] === "peer" && c.args[2] === "add");
		expect(peerAddCall?.args).toContain("--pairing-code-stdin");
		expect(peerAddCall?.args.join(" ")).not.toContain("SECRET-LOCAL-PAIRING-CODE");
		expect(peerAddCall?.stdinText?.trim()).toBe("SECRET-LOCAL-PAIRING-CODE-1");

		// 模拟远端执行过 peer remove（remotePeersList 清空），pair-bidirectional 应识别缺侧并补齐，而不是误报 already_bidirectionally_paired。
		remotePeersList = [];
		const repaired = await executePairBidirectional(adapter, pairRunner, {
			peerSsh: "realmx@100.90.180.11",
			permissionLevel: "act_as_user",
		});
		expect(repaired.ok).toBe(true);
		expect(remotePeersList).toHaveLength(1);

		// 远端配对超时失败时：自动 revoke 本机刚签发的临时 read grant，且不提前修改全局开关。
		const failFixture = createFakeLocalAdapter();
		const failingRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: { host: "100.90.180.11", port: 3611 },
						},
						activeIngressListenerInThisRuntimeProcess: { host: "100.90.180.11", port: 3611 },
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return { ok: true, parsedJson: { ok: true, peers: [] }, stdout: "", stderr: "", exitCode: 0 };
			}
			throw new Error("SSH timeout");
		});
		const failedPair = await executePairBidirectional(failFixture.adapter, failingRunner, {
			peerSsh: "realmx@100.90.180.11",
			permissionLevel: "act_as_user",
			acceptsNewTasks: false,
		});
		expect(failedPair.ok).toBe(false);
		expect(failedPair.bidirectionalStatus).toBe("partial_failure_local_grant_issued_remote_pair_failed");
		expect(failFixture.spies.revokeGrantSpy).toHaveBeenCalledWith({ grantId: "local-issued-grant-uuid" });
		expect(failFixture.spies.updateSettingsSpy).not.toHaveBeenCalled();

		// 本机配对连接错误入口失败时：自动经 SSH revoke 远端刚签发的临时 read grant。
		const wrongUrlFixture = createFakeLocalAdapter({
			failLocalPairWithOwning: new Error("入口地址应答的实例不是签发这个配对码的实例"),
		});
		const revokedRemoteIds: string[] = [];
		const wrongUrlRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: { host: "100.90.180.11", port: 3611 },
						},
						activeIngressListenerInThisRuntimeProcess: { host: "100.90.180.11", port: 3611 },
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return { ok: true, parsedJson: { ok: true, peers: [] }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "peer" && input.args[2] === "add") {
				return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "grant" && input.args[2] === "issue") {
				return {
					ok: true,
					parsedJson: { ok: true, grant: { grantId: "remote-temp-read-id" }, pairingCode: "TEMP-CODE" },
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "grant" && input.args[2] === "revoke") {
				revokedRemoteIds.push(input.args[4] as string);
				return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
			}
			throw new Error(`unexpected ${input.args.join(" ")}`);
		});
		const wrongUrlResult = await executePairBidirectional(wrongUrlFixture.adapter, wrongUrlRunner, {
			peerSsh: "realmx@100.90.180.11",
			permissionLevel: "act_as_user",
		});
		expect(wrongUrlResult.ok).toBe(false);
		expect(revokedRemoteIds).toEqual(["remote-temp-read-id"]);

		// 反向握手 SSH 超时/不可解析时，绝不跳过反向校验返回 ok: true。
		const reverseCheckDropFixture = createFakeLocalAdapter({
			peerCheckPermissionByPeerId: { kimqcvgglqm5: "read" },
		});
		const reverseCheckDropRunner: RemoteKanbanSshCommandRunner = vi.fn(async (input) => {
			if (input.args[1] === "show") {
				return {
					ok: true,
					parsedJson: {
						ok: true,
						identity: { persistentKanbanInstanceId: "kimqcvgglqm5", displayName: "M4 MM" },
						settings: {
							acceptsNewTasksFromPeerInstances: false,
							releasesTasksToPeerInstances: false,
							ingressListener: { host: "100.90.180.11", port: 3611 },
						},
						activeIngressListenerInThisRuntimeProcess: { host: "100.90.180.11", port: 3611 },
					},
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "list") {
				return { ok: true, parsedJson: { ok: true, peers: [] }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "peer" && input.args[2] === "add") {
				return { ok: true, parsedJson: { ok: true }, stdout: "", stderr: "", exitCode: 0 };
			}
			if (input.args[1] === "grant" && input.args[2] === "issue") {
				return {
					ok: true,
					parsedJson: { ok: true, grant: { grantId: "remote-grant-ok" }, pairingCode: "CODE" },
					stdout: "",
					stderr: "",
					exitCode: 0,
				};
			}
			if (input.args[1] === "peer" && input.args[2] === "check") {
				throw new Error("SSH disconnected during reverse check");
			}
			throw new Error(`unexpected ${input.args.join(" ")}`);
		});
		const droppedReverseCheck = await executePairBidirectional(
			reverseCheckDropFixture.adapter,
			reverseCheckDropRunner,
			{
				peerSsh: "realmx@100.90.180.11",
				permissionLevel: "read",
			},
		);
		expect(droppedReverseCheck.ok).toBe(false);
		expect(droppedReverseCheck.bidirectionalStatus).toBe("verification_reverse_handshake_failed");
	});

	it("SSH 脚本在极简 PATH 下兼容 sh/zsh、隔离 stdin 给最终 kanban、并为 #!/usr/bin/env node 补齐 PATH", async () => {
		expect(() => validatePeerSshTarget("-oProxyCommand=evil")).toThrow("不能以 '-' 开头");
		expect(() => validatePeerSshTarget("user@host;id")).toThrow("非法字符");
		expect(() => validateSafeGrantIdForRemoteCommand("abc; id")).toThrow("grantId 格式不合法");
		expect(shouldUseInteractiveSshMode({ isStdinTty: true, isInsideKanbanTaskAgentSession: true })).toBe(false);
		expect(shouldUseInteractiveSshMode({ isStdinTty: true, isInsideKanbanTaskAgentSession: false })).toBe(true);
		const sshArgs = buildSshCliArguments({
			peerSsh: "realmx@100.90.180.11",
			remoteScript: "echo ok",
			isInteractiveTty: false,
		});
		expect(sshArgs).toEqual([
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=10",
			"--",
			"realmx@100.90.180.11",
			"echo ok",
		]);

		// 真实执行生成的远端脚本：极简 PATH（不含 node），自定义目录放 node 软链 + `#!/usr/bin/env node` 的假 kanban，
		// 同时验证 stdin 配对码原样送达且无 zsh NOMATCH 噪音。
		const tempRoot = await mkdtemp(join(tmpdir(), "kanban-remote-ssh-script-"));
		try {
			const customBinDir = join(tempRoot, "custom-node-bin");
			const fakeHome = join(tempRoot, "empty-home");
			await execFileAsync("/bin/mkdir", ["-p", customBinDir, fakeHome]);
			await symlink(process.execPath, join(customBinDir, "node"));
			const fakeKanbanPath = join(customBinDir, "kanban");
			await writeFile(
				fakeKanbanPath,
				`#!/usr/bin/env node
const fs = require("node:fs");
const stdin = fs.readFileSync(0, "utf8").trim();
process.stdout.write(JSON.stringify({ ok: true, argv: process.argv.slice(2), stdin }));
`,
				"utf8",
			);
			await chmod(fakeKanbanPath, 0o755);

			const script = buildRemoteKanbanInvocationScript(
				["instance", "peer", "add", "--url", "http://100.64.0.10:3612", "--pairing-code-stdin"],
				fakeKanbanPath,
			);
			const runWithShell = async (shellPath: string) =>
				await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
					const child = execFile(
						shellPath,
						["-c", script],
						{ env: { HOME: fakeHome, PATH: "/usr/bin:/bin", SHELL: "/bin/sh" } },
						(error, stdout, stderr) => {
							if (error) reject(Object.assign(error, { stdout, stderr }));
							else resolve({ stdout, stderr });
						},
					);
					child.stdin?.end("MY-SECRET-PAIRING-TOKEN\n");
				});

			const shOut = await runWithShell("/bin/sh");
			expect(shOut.stderr).toBe("");
			expect(JSON.parse(shOut.stdout)).toEqual({
				ok: true,
				argv: ["instance", "peer", "add", "--url", "http://100.64.0.10:3612", "--pairing-code-stdin"],
				stdin: "MY-SECRET-PAIRING-TOKEN",
			});

			// 无显式 --peer-kanban-bin、空 HOME 时在 /bin/sh 下自动探测不产生 NOMATCH 并输出 JSON 错误。
			const autoScript = buildRemoteKanbanInvocationScript(["instance", "show"]);
			expect(autoScript.startsWith("/bin/sh -c '")).toBe(true);
			expect(autoScript).toContain("</dev/null");
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("peer add 配对码来源解析支持 --pairing-code-stdin 并拦截空串冲突", async () => {
		expect(
			await resolvePeerAddPairingCodeFromCliOptions(
				{ pairingCodeStdin: true },
				{ readStdinText: async () => "  TOKEN-FROM-STDIN \n" },
			),
		).toBe("TOKEN-FROM-STDIN");
		await expect(
			resolvePeerAddPairingCodeFromCliOptions(
				{ pairingCode: "", pairingCodeStdin: true },
				{ readStdinText: async () => "TOKEN" },
			),
		).rejects.toThrow("必须且只能给出一个");
		await expect(
			resolvePeerAddPairingCodeFromCliOptions({ pairingCodeStdin: true }, { readStdinText: async () => "   " }),
		).rejects.toThrow("配对码不能为空");
	});
});
