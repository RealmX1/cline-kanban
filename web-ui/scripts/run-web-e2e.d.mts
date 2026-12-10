export interface WebE2eSandboxGuardResult {
	allowed: boolean;
	reasonCode: "rvf_reviewer_session" | "codex_seatbelt_sandbox" | "codex_sandbox_network_disabled" | null;
	message: string | null;
}

export function evaluateWebE2eSandboxGuard(env?: NodeJS.ProcessEnv): WebE2eSandboxGuardResult;
