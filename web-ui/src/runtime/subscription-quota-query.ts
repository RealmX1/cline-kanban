import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	SubscriptionQuotaForecastSnapshot,
	SubscriptionQuotaNotificationChannelInput,
	SubscriptionQuotaNotificationChannelRedacted,
	SubscriptionQuotaObserverSettings,
} from "@/runtime/types";

export async function fetchGatedSubscriptionQuotaForecast(): Promise<SubscriptionQuotaForecastSnapshot> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.getGatedForecast.query();
}

export async function fetchSubscriptionQuotaDiagnosticsSnapshot(): Promise<SubscriptionQuotaForecastSnapshot> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.getDiagnosticsSnapshot.query();
}

export async function refreshSubscriptionQuotaNow(): Promise<SubscriptionQuotaForecastSnapshot> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.refreshNow.mutate({ forceBypassLeaderElection: true });
}

export async function fetchSubscriptionQuotaSettings(): Promise<SubscriptionQuotaObserverSettings> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.getSettings.query();
}

export async function saveSubscriptionQuotaSettings(
	settings: SubscriptionQuotaObserverSettings,
): Promise<SubscriptionQuotaObserverSettings> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.saveSettings.mutate(settings);
}

export async function listSubscriptionQuotaNotificationChannels(): Promise<
	SubscriptionQuotaNotificationChannelRedacted[]
> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.listNotificationChannels.query();
}

export async function saveSubscriptionQuotaNotificationChannel(
	input: SubscriptionQuotaNotificationChannelInput,
): Promise<SubscriptionQuotaNotificationChannelRedacted> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.saveNotificationChannel.mutate(input);
}

export async function deleteSubscriptionQuotaNotificationChannel(channelId: string): Promise<{ deleted: boolean }> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.deleteNotificationChannel.mutate({ channelId });
}

export async function testSubscriptionQuotaNotificationChannel(
	channelId: string,
): Promise<{ ok: boolean; error: string | null }> {
	const trpcClient = getRuntimeTrpcClient(null);
	return await trpcClient.subscriptionQuota.testNotificationChannel.mutate({ channelId });
}
