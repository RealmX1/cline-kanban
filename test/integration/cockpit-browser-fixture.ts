import type { createCockpitService } from "../../src/cockpit/service";
import { type RuntimeTrpcContext, runtimeAppRouter } from "../../src/trpc/app-router";
export function browser(service: ReturnType<typeof createCockpitService>) {
	const context = {
		requestedWorkspaceId: null,
		workspaceScope: null,
		peerKanbanInstanceAccessorPrincipal: null,
		kanbanRequestOriginActorEvidence: {
			decodedCliActorClaimsRequestHeader: { cliActorClaimsRequestHeaderStatus: "absent" },
			webUiPageLoadRequestOriginNonceVerificationStatus: "verified",
		},
		hasBrowserRequestOriginHeaders: true,
		hasTrustedBrowserOriginForQuotaControlPlane: true,
		webUiPageLoadRequestOriginNonceBrowserSessionBound: true,
		hasVerifiedBrowserUiSessionCookie: true,
		cockpit: service,
		cockpitSessionId: "browser",
	} as unknown as RuntimeTrpcContext;
	return { context, client: runtimeAppRouter.createCaller(context).cockpit };
}
