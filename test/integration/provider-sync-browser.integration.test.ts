import { expect, it, vi } from "vitest";
import { createCockpitService } from "../../src/cockpit/service";
import { runtimeAppRouter } from "../../src/trpc/app-router";
import { createTempDir } from "../utilities/temp-dir";
import { browser } from "./cockpit-browser-fixture";

vi.mock("@napi-rs/keyring", () => ({
	AsyncEntry: class {
		async getPassword() {
			return null;
		}
	},
}));
it("共享、凭据和探活接口仅接受当前实例的人机设置会话", async () => {
	const tmp = createTempDir("sync-browser");
	vi.stubEnv("KANBAN_NOTIFICATION_ARCHIVE_TEST_ROOT", tmp.path);
	const service = createCockpitService(async () => ({ items: [], sources: [] }));
	try {
		const { context } = browser(service);
		const caller = runtimeAppRouter.createCaller(context).notificationIntelligence;
		expect((await caller.providerSyncStatus()).enabled).toBe(false);
		for (const patch of [
			{ requestedWorkspaceId: "example" },
			{ hasVerifiedBrowserUiSessionCookie: false },
			{ authenticatedViaInternalCliTokenOnly: true },
			{ browserViewingPeerKanbanInstanceProjectId: "elsewhere" },
			{ webUiPageLoadRequestOriginNonceBrowserSessionBound: false },
			{
				kanbanRequestOriginActorEvidence: {
					...context.kanbanRequestOriginActorEvidence,
					decodedCliActorClaimsRequestHeader: {
						cliActorClaimsRequestHeaderStatus: "present" as const,
						claims: {
							claimedEnvironmentVariableValuesByName: { KANBAN_TASK_ID: "testing" },
							invokingProcessWorkingDirectory: null,
							invokingKanbanCliCodeVersion: "test",
						},
					},
				},
			},
		]) {
			const routed = runtimeAppRouter.createCaller({ ...context, ...patch });
			const client = routed.notificationIntelligence;
			await expect(routed.support.setTaskAssistanceModelProviderRoutingSettings({})).rejects.toMatchObject({
				code: "FORBIDDEN",
			});
			await expect(client.providerSyncStatus()).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(client.providerSync({ action: "sync" })).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(client.getSettings()).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(client.testProvider({ modelProviderId: "fixture" })).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	} finally {
		service.dispose();
		vi.unstubAllEnvs();
		tmp.cleanup();
	}
});
