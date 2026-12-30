import { Compass } from "lucide-react";
import { useEffect, useState } from "react";
import { useNonModalFloatingFormWindowHost } from "@/components/non-modal-floating-form-window-host-provider";
import { cn } from "@/components/ui/cn";
import {
	reacquireKanbanWebUiPageLoadRequestOriginNonceFromRuntime as issueNonce,
	readKanbanWebUiPageLoadRequestOriginNonceForOutgoingRuntimeRequests as readNonce,
} from "@/runtime/kanban-web-ui-page-load-request-origin-nonce-store";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import { focusCockpit } from "./navigation";

export class SessionExpired extends Error {}

type Client = ReturnType<typeof getRuntimeTrpcClient>["cockpit"];
type Request = Parameters<Client["forward"]["mutate"]>[0]["request"];
export class PeerError extends Error {
	constructor(readonly reason: string) {
		super(reason);
	}
	get data() {
		return {
			code: this.reason === "conflict" ? "CONFLICT" : this.reason === "bad_input" ? "BAD_REQUEST" : undefined,
		};
	}
}

function remote(client: Client, owner: string) {
	function method<K extends Request["name"] & keyof Client>(name: K) {
		// 运行时根据 name 在两端选用与本机过程相同的校验器。
		return {
			mutate: async (input: unknown = null, options?: { signal?: AbortSignal }) => {
				const result = await client.forward.mutate(
					{ owner, request: { name, input } as Request },
					{ signal: options?.signal, context: { sendAsIndependentHttpRequest: true } },
				);
				if (result.status !== "ok") throw new PeerError(result.status);
				if (name === "listItems" && result.cockpitHost && result.data && typeof result.data === "object")
					return { ...result.data, cockpitHost: result.cockpitHost };
				return result.data;
			},
		} as Client[K];
	}
	return {
		listItems: method("listItems"),
		getItem: method("getItem"),
		getConflict: method("getConflict"),
		getEvidence: method("getEvidence"),
		getHandlingResult: method("getHandlingResult"),
		handleItem: method("handleItem"),
		saveDraft: method("saveDraft"),
		getInboxBadgeSummary: method("getInboxBadgeSummary"),
		listRecentHandlingRequests: method("listRecentHandlingRequests"),
		listAnnotations: method("listAnnotations"),
	};
}

export async function cockpitClient(renew = false, owner?: string) {
	if (renew) {
		const status = await fetch("/api/passcode/status", { credentials: "same-origin", cache: "no-store" });
		if (status.status === 401 || status.status === 403) throw new SessionExpired();
		if (!status.ok) throw new Error("暂时无法连接看板");
		if ((await status.json())?.authenticated !== true) throw new SessionExpired();
	}
	if (renew || !readNonce()) await issueNonce();
	const client = getRuntimeTrpcClient(null).cockpit;
	return owner ? remote(client, owner) : client;
}
export async function devices() {
	await cockpitClient();
	try {
		return await readDevices();
	} catch {
		// 目录同样绑定本机浏览器会话。仅重取一次，不重放处理请求。
		await cockpitClient(true);
		return readDevices();
	}
}
async function readDevices() {
	const data = await getRuntimeTrpcClient(null).cockpit.devices.mutate(undefined, {
		context: { sendAsIndependentHttpRequest: true },
	});
	return data?.peers ? data : { local: "本机", peers: [], revision: 0 };
}

const visibilityChannel = "cockpit.device-visibility";
export async function setDevice(owner: string, disabled: boolean) {
	await cockpitClient();
	const result = await getRuntimeTrpcClient(null).cockpit.setDevice.mutate(
		{ owner, disabled },
		{ context: { sendAsIndependentHttpRequest: true } },
	);
	if (typeof BroadcastChannel !== "undefined") {
		const channel = new BroadcastChannel(visibilityChannel);
		channel.postMessage("refresh");
		channel.close();
	}
	return result;
}

export function CockpitEntry({ compact = false }: { compact?: boolean }) {
	const forms = useNonModalFloatingFormWindowHost();
	const [count, setCount] = useState<string>("");
	useEffect(() => {
		let active = true;
		let revision = 0;
		let lastDirectory: string | undefined;
		let paired: boolean | undefined;
		async function refresh() {
			const current = ++revision;
			try {
				const { counts, complete } = await (await cockpitClient()).getInboxBadgeSummary.mutate();
				let sum = counts.pending;
				let partial = !complete;
				const show = () => {
					if (active && current === revision) setCount(partial || waiting ? (sum ? `≥${sum}` : "…") : String(sum));
				};
				let waiting = 0;
				show();
				const directory = await devices().catch(() => {
					partial = true;
					return { peers: [] };
				});
				if (!active || current !== revision) return;
				if ("revision" in directory) {
					lastDirectory = JSON.stringify(directory);
					paired = !!directory.peers.length;
				}
				const peers = directory.peers.filter((p) => !p.disabled);
				waiting = peers.length;
				show();
				await Promise.all(
					peers.map(async (p) => {
						try {
							const summary = await (await cockpitClient(false, p.id)).getInboxBadgeSummary.mutate();
							sum += summary.counts.pending;
							partial ||= !summary.complete;
						} catch (e) {
							if (!(e instanceof PeerError && e.reason === "disabled")) partial = true;
						}
						waiting--;
						show();
					}),
				);
			} catch {
				if (active && current === revision) setCount("");
			}
		}
		void refresh();
		window.addEventListener("focus", refresh);
		const visible = () => {
			if (!document.hidden && paired !== false) void refresh();
		};
		document.addEventListener("visibilitychange", visible);
		const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(visibilityChannel) : null;
		channel?.addEventListener("message", refresh);
		// 其他浏览器接不到同源广播，仅在前台低频核对本机设置版本。
		const timer = window.setInterval(() => {
			if (document.hidden || paired === false) return;
			void devices()
				.then((next) => {
					if (active && JSON.stringify(next) !== lastDirectory) void refresh();
				})
				.catch(() => undefined);
		}, 45000);
		return () => {
			active = false;
			window.clearInterval(timer);
			channel?.close();
			window.removeEventListener("focus", refresh);
			document.removeEventListener("visibilitychange", visible);
		};
	}, []);
	return (
		<a
			href={`${location.pathname}?view=cockpit`}
			onClick={(event) => {
				if (!plainClick(event)) return;
				event.preventDefault();
				if (focusCockpit()) return;
				if (
					(forms?.hasOpenWindows || document.querySelector("[data-non-modal-floating-form-window]")) &&
					!window.confirm(
						"进入驾驶舱会关闭当前填写窗口，未保存的内容可能丢失。要继续吗？可取消后用修饰键或中键在新标签页打开。",
					)
				)
					return;
				history.pushState({ fromBoard: true, boardUrl: location.href }, "", event.currentTarget.href);
				window.dispatchEvent(new Event("open-cockpit"));
			}}
			data-verification-anchor="cockpit-entry"
			title="驾驶舱"
			aria-label={`驾驶舱 ${count}`}
			className={cn(
				"inline-flex shrink-0 items-center justify-center gap-1 rounded-md text-sm text-text-primary hover:bg-surface-3 focus-visible:outline-accent",
				compact ? "sticky left-0 z-10 bg-surface-1 min-h-11 min-w-11" : "px-2 h-8",
			)}
		>
			<Compass size={17} className="text-status-blue" />
			{!compact && "驾驶舱"}
			{count && count !== "0" && <span className="text-xs font-semibold tabular-nums">{count}</span>}
		</a>
	);
}

export function plainClick(event: React.MouseEvent) {
	return (
		!event.defaultPrevented &&
		event.button === 0 &&
		!event.metaKey &&
		!event.ctrlKey &&
		!event.shiftKey &&
		!event.altKey
	);
}
