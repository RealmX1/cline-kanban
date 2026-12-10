import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeInitiativeArchiveRequest,
	RuntimeInitiativeCreateRequest,
	RuntimeInitiativeUpdateRequest,
} from "@/runtime/types";

export async function listInitiativesOnRuntime() {
	return await getRuntimeTrpcClient(null).projects.listInitiatives.query();
}

export async function createInitiativeOnRuntime(input: RuntimeInitiativeCreateRequest) {
	return await getRuntimeTrpcClient(null).projects.createInitiative.mutate(input);
}

export async function updateInitiativeOnRuntime(input: RuntimeInitiativeUpdateRequest) {
	return await getRuntimeTrpcClient(null).projects.updateInitiative.mutate(input);
}

export async function setInitiativeArchivedOnRuntime(input: RuntimeInitiativeArchiveRequest) {
	return await getRuntimeTrpcClient(null).projects.setInitiativeArchived.mutate(input);
}
