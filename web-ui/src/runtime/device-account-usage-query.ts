import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export function readDeviceUsageOverview(sampleOnDemand = true) {
	return getRuntimeTrpcClient(null).deviceUsage.getOverview.query({ sampleOnDemand });
}
