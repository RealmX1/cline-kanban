import { Check, ChevronDown, CloudOff, KeyRound, RefreshCw, ShieldCheck, Unplug } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/components/ui/cn";
import {
	type NotificationProviderProfile,
	notificationIntelligenceClient,
} from "@/runtime/notification-intelligence-query";

type Client = ReturnType<typeof notificationIntelligenceClient>;
type Status = Awaited<ReturnType<Client["providerSyncStatus"]["query"]>>;
type Action = Parameters<Client["providerSync"]["mutate"]>[0];
const inputStyle = "min-w-0 rounded border border-border bg-surface-0 px-2 py-1.5 text-sm";
const time = (at?: number) =>
	at
		? new Date(at).toLocaleString("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
		: "尚无记录";
const labels = {
	requests: "请求",
	success: "成功",
	failure: "失败",
	input: "输入 token",
	output: "输出 token",
	seconds: "识别秒数",
	characters: "朗读字符",
};
function KeyUsage({ usage }: { usage: NonNullable<Status["usage"]> }) {
	return (
		<details className="border-t border-border pt-3">
			<summary className="cursor-pointer font-medium">按密钥查看累计用量</summary>
			<p className="my-2 text-xs text-text-secondary">
				本机自 {time(usage.started)} 起 · 对方自 {time(usage.peerSince)} 起，截至 {time(usage.peerAsOf)}
				。只计发起的请求，停用期间不计，异常退出可能漏记。
			</p>
			{!usage.keys.length && <p>还没有共享密钥或用量报告。</p>}
			{usage.keys.map((item) => (
				<div key={item.shortId} className="mt-3">
					<h5 className="mb-1 flex items-center gap-2 font-medium">
						<KeyRound size={14} />
						{item.label} <span className="font-mono text-xs text-text-secondary">{item.shortId}</span>
					</h5>
					<table className="w-full text-right text-xs tabular-nums">
						<thead className="text-text-secondary">
							<tr>
								<th className="text-left">累计</th>
								<th>本机</th>
								<th>另一台</th>
								<th>合计</th>
							</tr>
						</thead>
						<tbody>
							{(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
								<tr key={k} className="border-t border-border">
									<td className="py-1.5 text-left">{labels[k]}</td>
									{([item.local, item.remote, item.total] as const).map((group, index) => (
										<td key={["local", "peer", "sum"][index]}>
											{(k === "input" && group?.missingInput) || (k === "output" && group?.missingOutput)
												? group?.[k]
													? `未知，已知 ${group[k].toLocaleString("zh-CN")}`
													: "未知"
												: (group?.[k]?.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) ?? "未知")}
										</td>
									))}
								</tr>
							))}
						</tbody>
					</table>
				</div>
			))}
		</details>
	);
}

function canShare(p: NotificationProviderProfile) {
	if (p.credentialSource !== "system_credential_store") return false;
	if (!p.baseUrl) return true;
	try {
		const url = new URL(p.baseUrl);
		return (
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			url.protocol === "https:" &&
			!/^(localhost|127\..+|\[::1\])\.?$/iu.test(url.hostname)
		);
	} catch {
		return false;
	}
}
function fieldName(field: string) {
	const [kind, id] = field.split("/");
	if (kind === "speech") return "云端朗读";
	if (kind === "route") return id === "shared" ? "各用途默认路由" : `用途路由 · ${id}`;
	return `${id} · ${kind === "model" ? "默认模型" : "地址与密钥"}`;
}

export function ProviderSyncSettings({
	onPaired,
	revision,
	profiles,
	dirty,
	refresh,
	disabled,
}: {
	onPaired: (paired: boolean) => void;
	revision: string;
	profiles: NotificationProviderProfile[];
	dirty: boolean;
	refresh: () => void;
	disabled: boolean;
}) {
	const [status, setStatus] = useState<Status>();
	const [failure, setFailure] = useState("");
	const scope = useRef<string | undefined>(undefined);
	const [alias, setAlias] = useState("");
	const [excluded, setExcluded] = useState<string[]>([]);
	const [models, setModels] = useState<Record<string, string>>({});
	const [input, setInput] = useState("");
	const [shown, setShown] = useState("");
	const [expanded, setExpanded] = useState(false);
	const [rotate, setRotate] = useState(false);
	const [busy, setBusy] = useState(false);
	const [changed, setChanged] = useState(false);
	const sequence = useRef(0);
	useEffect(() => {
		let disposed = false;
		async function load(initial: boolean) {
			const stamp = sequence.current;
			try {
				const result = await notificationIntelligenceClient().providerSyncStatus.query();
				if (disposed || stamp !== sequence.current) return;
				setStatus(result);
				setFailure("");
				if (initial) {
					scope.current = result.scope;
					onPaired(result.paired);
					setAlias(result.alias);
					setExcluded(result.excluded);
					setModels(result.models);
				}
			} catch {
				if (!disposed) setFailure("无法读取共享状态，请从当前实例的设置页重试");
			}
		}
		void load(true);
		const timer = window.setInterval(() => {
			if (!document.hidden) void load(false);
		}, 30000);
		return () => {
			disposed = true;
			window.clearInterval(timer);
		};
	}, [revision, onPaired]);
	async function execute(action: Action) {
		sequence.current++;
		setFailure("");
		setBusy(true);
		setInput("");
		setRotate(false);
		try {
			const { pairingCode, ...result }: Status & { pairingCode?: string } =
				await notificationIntelligenceClient().providerSync.mutate(action);
			setStatus(result);
			if (pairingCode) setShown(pairingCode);
			onPaired(result.paired);
			if (!result.error || (action.action === "options" && result.paired)) {
				scope.current = result.scope;
				setModels(result.models);
				setExcluded(result.excluded);
				setAlias(result.alias);
			}
			if (!result.error) {
				setChanged(true);
				setExpanded(false);
			}
		} catch {
			setFailure("操作未完成，请检查浏览器会话和 SSH 别名后重试");
		} finally {
			sequence.current++;
			setBusy(false);
		}
	}
	const problem = failure || status?.error;
	const paired = status?.paired,
		enabled = status?.enabled;
	const pairing = { scope: scope.current, alias: alias.trim(), excluded };
	return (
		<fieldset
			disabled={disabled || busy}
			className="min-w-0 space-y-3 rounded-lg border border-border bg-surface-1 p-4"
			data-verification-anchor="provider-sync"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h4 className="flex items-center gap-2 font-semibold">
					<ShieldCheck size={17} className="text-status-cyan" />
					跨设备共享 API
					<span className={cn("text-xs font-normal", enabled ? "text-status-green" : "text-text-secondary")}>
						{enabled ? "已开启" : status ? "已关闭" : "读取中"}
					</span>
				</h4>
				<div className="flex gap-2">
					{enabled && (
						<Button
							size="sm"
							icon={<RefreshCw size={13} className={busy ? "animate-spin" : ""} />}
							onClick={() => void execute({ action: "sync" })}
						>
							立即同步
						</Button>
					)}
					{paired && (
						<Button size="sm" onClick={() => void execute({ action: "enabled", enabled: !enabled })}>
							{enabled ? "暂停" : "恢复共享"}
						</Button>
					)}
					<Button
						size="sm"
						variant={paired ? "ghost" : "primary"}
						disabled={!status}
						onClick={() => setExpanded(!expanded)}
						iconRight={<ChevronDown size={14} />}
					>
						{paired ? "管理" : "设置共享"}
					</Button>
				</div>
			</div>
			<p className="text-xs leading-relaxed text-text-secondary">
				两台设备各自直连服务商。密钥、地址、默认模型和用途路由加密同步。识别沿用 OpenAI
				档案。提示词、音色和环境变量留在本机。
			</p>
			{paired && (
				<p className="text-xs text-text-secondary">
					{status.peer ? "已连接另一台" : "等待另一台加入"} · 待确认 {status.pending} 项 · 上次同步{" "}
					{time(status.lastSync)} · 上次上传 {time(status.lastUpload)}
				</p>
			)}
			{problem && (
				<p role="alert" className="flex items-center gap-2 text-xs text-status-gold">
					<CloudOff size={16} />
					{problem}
				</p>
			)}
			{shown && (
				<div className="space-y-2 rounded-md border border-status-gold/40 p-3">
					<p>配对码只显示这一次。请直接粘贴到另一台设置页，持有码的人可以读取和修改共享配置。</p>
					<input
						readOnly
						aria-label="本次配对码"
						className={cn(inputStyle, "w-full font-mono")}
						value={shown}
						onFocus={(e) => e.target.select()}
					/>
					<Button size="sm" onClick={() => setShown("")}>
						已保存，隐藏配对码
					</Button>
				</div>
			)}
			{status?.conflicts.map((item) => (
				<div
					key={item.id}
					className="flex flex-wrap items-center justify-between gap-2 rounded border border-status-gold/40 p-2"
				>
					<span className="text-status-gold">
						{fieldName(item.field)} 有冲突
						<span className="block text-xs text-text-secondary break-all">
							本机 {item.local} · 另一台 {item.remote}
						</span>
					</span>
					<div className="flex gap-2">
						{(["local", "peer"] as const).map((side) => (
							<Button
								size="sm"
								disabled={dirty}
								key={side}
								onClick={() =>
									void execute({ action: "resolve", side, id: item.id, candidate: item.candidate })
								}
							>
								{side === "local" ? "保留本机" : "采用另一台"}
							</Button>
						))}
					</div>
				</div>
			))}
			{paired && !expanded && (
				<div className="flex flex-wrap gap-2">
					{profiles.map((p) => (
						<span key={p.modelProviderId} className="rounded bg-surface-2 px-2 py-1 text-xs">
							{p.displayName} ·{" "}
							{canShare(p) && !status.excluded.includes(p.modelProviderId) ? "跨设备" : "仅本机"}
							{status.models[p.modelProviderId] && ` · 本机 ${status.models[p.modelProviderId]}`}
						</span>
					))}
				</div>
			)}
			{expanded && (
				<div className="space-y-3 border-t border-border pt-3">
					<label className="flex flex-wrap items-center gap-2">
						本机 SSH 别名（以 kanban-config 开头）
						<input className={inputStyle} value={alias} onChange={(e) => setAlias(e.target.value)} />
					</label>
					<p className="text-xs text-text-secondary">
						勾选共享档案，将同步引用这些档案的首选、备用、用途路由与云端朗读绑定。开启后新保存的系统凭据档案会自动共享，改为仅本机不会撤回已发出的副本。
					</p>
					{profiles.map((p) => {
						const id = p.modelProviderId,
							share = canShare(p) && !excluded.includes(id);
						return (
							<div className="flex flex-wrap items-center gap-2" key={id}>
								<label className="flex flex-1 items-center gap-2">
									<input
										type="checkbox"
										disabled={!canShare(p)}
										checked={share}
										onChange={() => setExcluded(share ? [...excluded, id] : excluded.filter((i) => i !== id))}
									/>
									{p.displayName} · {share ? "跨设备" : "仅本机"}
								</label>
								{paired && share && (
									<input
										aria-label={`${p.displayName} 本机模型`}
										placeholder="本机模型，留空跟随共享"
										className={inputStyle}
										value={models[id] ?? ""}
										onChange={(e) => setModels({ ...models, [id]: e.target.value })}
									/>
								)}
							</div>
						);
					})}
					{paired && (
						<div className="flex flex-wrap gap-2">
							<Button
								size="sm"
								variant="primary"
								icon={<Check size={14} />}
								onClick={() =>
									void execute({
										action: "options",
										...pairing,
										models: Object.fromEntries(Object.entries(models).filter(([, v]) => v.trim())),
									})
								}
							>
								保存共享范围与本机模型
							</Button>
							<Button size="sm" variant="ghost" icon={<Unplug size={14} />} onClick={() => setRotate(!rotate)}>
								重新配对或移除设备
							</Button>
						</div>
					)}
					{(!paired || rotate) && (
						<div className="space-y-2">
							<p className="text-xs text-status-gold">
								配对仅限两台。更换配对码后旧设备无法接收新配置，请到服务商轮换已共享的密钥，并停用失去控制的中转机账号。
							</p>
							<Button
								size="sm"
								variant="primary"
								disabled={dirty || !!shown}
								onClick={() => void execute({ action: "create", ...pairing })}
							>
								{paired ? "确认更换配对码" : "生成配对码并开启"}
							</Button>
							<div className="flex flex-wrap gap-2">
								<input
									type="password"
									className={cn(inputStyle, "grow")}
									autoComplete="off"
									aria-label="输入配对码"
									placeholder="另一台生成的配对码"
									value={input}
									onChange={(e) => setInput(e.target.value)}
								/>
								<Button
									size="sm"
									disabled={dirty || !input.trim()}
									onClick={() => void execute({ action: "join", code: input, ...pairing })}
								>
									加入并开启
								</Button>
							</div>
						</div>
					)}
					{dirty && <p>请先保存或放弃已有的档案和路由修改，再配对或处理冲突。</p>}
				</div>
			)}
			{changed && !shown && (
				<Button variant="ghost" size="sm" disabled={dirty} onClick={refresh}>
					重新载入已同步的档案和路由
				</Button>
			)}
			{status?.usage && <KeyUsage usage={status.usage} />}
		</fieldset>
	);
}
