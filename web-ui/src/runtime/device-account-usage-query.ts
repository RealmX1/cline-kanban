import { getRuntimeTrpcClient } from "@/runtime/trpc-client";

export function readDeviceUsageOverview() {
	return getRuntimeTrpcClient(null).deviceUsage.getOverview.query();
}
