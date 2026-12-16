import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
export function notificationIntelligenceClient() {
	return getRuntimeTrpcClient(null).notificationIntelligence;
}
export type NotificationIntelligenceSettings = Awaited<
	ReturnType<ReturnType<typeof notificationIntelligenceClient>["getSettings"]["query"]>
>["settings"];
export type NotificationProviderProfile = Awaited<
	ReturnType<ReturnType<typeof notificationIntelligenceClient>["getSettings"]["query"]>
>["providers"][number];
export type ArchivedNotificationCandidate = Awaited<
	ReturnType<ReturnType<typeof notificationIntelligenceClient>["listArchive"]["query"]>
>["entries"][number];

type NotificationIntelligenceSettingsResponse = Awaited<
	ReturnType<ReturnType<typeof notificationIntelligenceClient>["getSettings"]["query"]>
>;
export type AuxiliaryAiSettings = NonNullable<NotificationIntelligenceSettingsResponse["auxiliaryAi"]>;
export type AuxiliaryAiProviderPreset = NonNullable<
	NotificationIntelligenceSettingsResponse["providerPresets"]
>[number];
export type AuxiliaryAiSystemPrompts = NonNullable<NotificationIntelligenceSettingsResponse["defaultSystemPrompts"]>;

export type AuxiliaryAiLegacyDefaultRoutes = NonNullable<
	NotificationIntelligenceSettingsResponse["legacyDefaultAiRoutes"]
>;
export type NotificationProviderSaveResponse = Awaited<
	ReturnType<ReturnType<typeof notificationIntelligenceClient>["saveProvider"]["mutate"]>
>;
export type NotificationProviderConnectionTestResult = Awaited<
	ReturnType<ReturnType<typeof notificationIntelligenceClient>["testProvider"]["mutate"]>
>;
