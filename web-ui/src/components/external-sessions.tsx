import type { RuntimeAppRouterOutputs } from "@runtime-trpc";
import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type {
	RuntimeTaskConversationSessionCreateRequest as Draft,
	RuntimeTaskAgentPermissionMode,
} from "@/runtime/types";
import { createRandomUuidV4WithInsecureContextFallback } from "@/utils/create-random-uuid-v4-with-insecure-context-fallback";

type Owner = { readOnly?: boolean; workspaceId: string; taskId: string; incarnation: number };
type Result = RuntimeAppRouterOutputs["runtime"]["externalDelegation"];
type Entry = Extract<Result, { action: "list" }>["records"][number];
type Host = Extract<Result, { action: "hosts" }>["hosts"][number];
type Role = "task_collaborator" | "by_the_way";
const field = "w-full rounded border border-border bg-surface-1 p-2 text-xs";
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function ExternalSessionForm({
	workspaceId,
	taskId,
	incarnation,
	sessionRole: role,
	initial,
	onDraft,
	onCreated,
}: Owner & { sessionRole?: Role; initial?: Draft; onDraft?: (patch: Partial<Draft>) => void; onCreated: () => void }) {
	const formId = useId();
	const [devices, setDevices] = useState<{ id: string; name: string }[]>([]);
	const [device, setDevice] = useState("");
	const [hosts, setHosts] = useState<Host[]>([]);
	const [agent, setAgent] = useState<Host["agent"]>("claude");
	const [model, setModel] = useState("");
	const [prompt, setPrompt] = useState(initial?.initialMessage ?? "");
	const [name, setName] = useState(initial?.conversationSessionName ?? "");
	const [permission, setPermission] = useState<RuntimeTaskAgentPermissionMode>(
		initial?.taskAgentPermissionMode ?? "auto_approve_file_edits_only",
	);
	const [materials, setMaterials] = useState("");
	const [write, setWrite] = useState(false);
	const [context, setContext] = useState<"fresh" | "extracted_from_main" | "extracted_from_creator">(
		initial?.contextSource === "extracted_from_main" ? "extracted_from_main" : "fresh",
	);
	const [plan, setPlan] = useState(initial?.startInPlanMode ?? false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const submission = useRef<{ fingerprint: string; key: string } | null>(null);
	const host = hosts.find((h) => h.agent === agent);
	useEffect(() => {
		let active = true;
		getRuntimeTrpcClient(workspaceId)
			.runtime.externalDelegation.query({ action: "targets", taskId })
			.then((result) => {
				if (!active || result.action !== "targets") return;
				const options = role ? result.targets : [{ id: "local", name: "本机" }, ...result.targets];
				setDevices(options);
				const preferred = result.defaultTarget ?? (role ? "" : "local");
				if (preferred && !options.some((t) => t.id === preferred)) {
					setError("默认目标不可用，请手动选择设备。");
					return;
				}
				setDevice(preferred);
			})
			.catch((e) => {
				if (active) setError(message(e));
			});
		return () => {
			active = false;
		};
	}, [workspaceId, taskId, role]);
	useEffect(() => {
		if (!device) return;
		let active = true;
		setHosts([]);
		setModel("");
		setError("");
		getRuntimeTrpcClient(workspaceId)
			.runtime.externalDelegation.query({ action: "hosts", taskId, executionInstance: device })
			.then((result) => {
				if (!active || result.action !== "hosts") return;
				setHosts(result.hosts);
				setAgent(result.hosts.find((h) => h.available)?.agent ?? "claude");
			})
			.catch((e) => {
				if (active) setError(message(e));
			});
		return () => {
			active = false;
		};
	}, [workspaceId, taskId, device]);
	const submit = async () => {
		if (!host?.available || busy) return;
		setBusy(true);
		setError("");
		try {
			const request = {
				taskId,
				incarnation,
				agent,
				model: model || undefined,
				prompt,
				executionInstance: device,
				context,
				name: name.trim() || undefined,
				permission,
				plan,
				role: role ?? (device === "local" && write ? ("isolated-write" as const) : ("read" as const)),
				materials: materials
					.split("\n")
					.map((s) => s.trim())
					.filter(Boolean),
			};
			const fingerprint = JSON.stringify(request);
			if (submission.current?.fingerprint !== fingerprint)
				submission.current = { fingerprint, key: createRandomUuidV4WithInsecureContextFallback() };
			await getRuntimeTrpcClient(workspaceId).runtime.updateExternalDelegation.mutate({
				...request,
				key: submission.current.key,
				action: "create",
			});
			submission.current = null;
			if (role) window.dispatchEvent(new Event("external-session-created"));
			onCreated();
		} catch (e) {
			setError(message(e));
		} finally {
			setBusy(false);
		}
	};
	return (
		<fieldset disabled={busy} className="my-2 min-w-0 space-y-2 rounded border border-border p-3 text-xs">
			<label className="block" htmlFor={`${formId}-target`}>
				执行设备
				<NativeSelect id={`${formId}-target`} value={device} onChange={(e) => setDevice(e.currentTarget.value)}>
					<option value="" disabled>
						选择已配对设备
					</option>
					{devices.map((d) => (
						<option key={d.id} value={d.id}>
							{d.name} · {d.id}
						</option>
					))}
				</NativeSelect>
			</label>
			<div className="grid grid-cols-2 gap-2">
				<label htmlFor={`${formId}-agent`}>
					Agent
					<NativeSelect
						id={`${formId}-agent`}
						value={agent}
						onChange={(e) => {
							setAgent(e.currentTarget.value as Host["agent"]);
							setModel("");
						}}
					>
						{hosts.map((h) => (
							<option key={h.agent} value={h.agent} disabled={!h.available}>
								{h.agent}
								{!h.available ? " · 不可用" : ""}
							</option>
						))}
					</NativeSelect>
				</label>
				<label htmlFor={`${formId}-model`}>
					模型
					<NativeSelect id={`${formId}-model`} value={model} onChange={(e) => setModel(e.currentTarget.value)}>
						<option value="">设备默认</option>
						{host?.models.map((m) => (
							<option key={m} value={m}>
								{m}
							</option>
						))}
					</NativeSelect>
				</label>
			</div>
			{!host?.available && device && !error && <p>{host?.reason ?? "正在探测设备能力…"}</p>}
			{role ? (
				<>
					<input
						className={field}
						value={name}
						onChange={(e) => {
							setName(e.currentTarget.value);
							onDraft?.({ conversationSessionName: e.currentTarget.value || undefined });
						}}
						placeholder="会话名称"
						maxLength={80}
					/>
					<NativeSelect
						aria-label="远端上下文"
						value={context}
						onChange={(e) => setContext(e.currentTarget.value as typeof context)}
					>
						<option value="fresh">全新上下文</option>
						<option value="extracted_from_main">提取主会话关键上下文并发送给目标设备</option>
						<option value="extracted_from_creator">提取创建者关键上下文并发送给目标设备</option>
					</NativeSelect>
					{role === "task_collaborator" && (
						<NativeSelect
							aria-label="远端权限"
							value={permission}
							onChange={(e) => {
								const taskAgentPermissionMode = e.currentTarget.value as RuntimeTaskAgentPermissionMode;
								setPermission(taskAgentPermissionMode);
								onDraft?.({ taskAgentPermissionMode });
							}}
						>
							<option value="ask_for_every_tool_use">严格询问（远端只读）</option>
							<option value="auto_approve_file_edits_only">允许编辑，命令逐次询问</option>
							<option value="bypass_all_permission_prompts">完全放权（远端命令仍需审批）</option>
						</NativeSelect>
					)}
					{role === "task_collaborator" && (
						<label className="block">
							<input type="checkbox" checked={plan} onChange={(e) => setPlan(e.currentTarget.checked)} />{" "}
							以计划模式启动（远端本会话只读）
						</label>
					)}
					<p className="text-text-secondary">
						{role === "by_the_way" || plan || permission === "ask_for_every_tool_use"
							? "只读访问原机工作树"
							: "使用原机实时工作树，写入需要单独信任，命令逐次审批"}
					</p>
				</>
			) : (
				<>
					<label className="block">
						<input
							type="checkbox"
							disabled={device !== "local"}
							checked={device === "local" && write}
							onChange={(e) => setWrite(e.currentTarget.checked)}
						/>{" "}
						隔离工作区写入并交回变更（默认只读）
					</label>
					<textarea
						className={field}
						aria-label="材料"
						placeholder="可选材料，每行一个工作树内相对文件路径"
						value={materials}
						onChange={(e) => setMaterials(e.currentTarget.value)}
					/>
				</>
			)}
			<textarea
				className={field}
				rows={4}
				aria-label="发给外部 Agent 的消息"
				placeholder={role ? "向远端 Claude 发送首条消息" : "希望审查的内容与报告要求"}
				value={prompt}
				onChange={(e) => {
					setPrompt(e.currentTarget.value);
					onDraft?.({ initialMessage: e.currentTarget.value });
				}}
			/>
			{error && <p role="alert">{error}</p>}
			<Button
				size="sm"
				variant="primary"
				disabled={!prompt.trim() || !host?.available || busy}
				onClick={() => void submit()}
			>
				{busy ? "正在提交…" : role ? "创建远程会话" : "派发委派"}
			</Button>
		</fieldset>
	);
}

function ExternalSession({
	entry,
	owner,
	refresh,
	deviceName,
}: {
	entry: Entry;
	owner: Owner;
	refresh: () => void;
	deviceName?: string;
}) {
	const [text, setText] = useState("");
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState("");
	const { workspaceId, taskId, incarnation } = owner;
	const run = async (action: "cancel" | "report" | "continue" | "approve", allow = false) => {
		setBusy(true);
		setNotice("");
		try {
			const selected = { taskId, incarnation, id: entry.id, nativeId: entry.nativeId };
			const input =
				action === "continue"
					? { ...selected, action, prompt: text }
					: action === "approve"
						? { ...selected, action, callId: entry.approval?.callId ?? "", allow }
						: action === "cancel"
							? { ...selected, action, turn: entry.history.length }
							: { ...selected, action };
			await getRuntimeTrpcClient(workspaceId).runtime.updateExternalDelegation.mutate(input);
			if (action === "continue") setText("");
			if (action === "report") setNotice("已提交回报");
			refresh();
		} catch (e) {
			setNotice(message(e));
		} finally {
			setBusy(false);
		}
	};
	const isSide = entry.access === "peer" || entry.access === "discussion";
	const running = entry.status === "running";
	return (
		<details open={entry.approval ? true : undefined} className="mb-2 rounded border border-border p-2 text-xs">
			<summary className="cursor-pointer break-words">
				{entry.access === "peer" ? "Peer" : entry.access === "discussion" ? "By the way" : "委派"} · {entry.agent} ·{" "}
				{deviceName ?? entry.executionInstance} ·{" "}
				{{ running: "运行中", completed: "已完成", failed: "失败", cancelled: "已取消" }[entry.status]}
				{entry.approval ? " · 待审批" : ""}
				<br />
				{entry.name ?? entry.prompt.split("\n\n--- 已提取的上下文")[0]?.slice(0, 72)}
			</summary>
			<p className="my-2 break-all text-text-secondary">
				{entry.id} · {entry.model ?? "设备默认"} · 工作区归原机
			</p>
			{entry.history.map((turn, index) => (
				<div className="my-2 whitespace-pre-wrap break-words" key={`${entry.id}-${index}`}>
					<p>{turn.prompt.split("\n\n--- 已提取的上下文")[0]}</p>
					{(turn.report || turn.error) && (
						<p className="mt-1 rounded bg-surface-2 p-2">{turn.report ?? turn.error}</p>
					)}
				</div>
			))}
			{!entry.history.length && <p className="whitespace-pre-wrap break-words">{entry.prompt}</p>}
			{entry.report && entry.history.at(-1)?.report !== entry.report && (
				<p className="whitespace-pre-wrap break-words">{entry.report}</p>
			)}
			{entry.patchFile && <p className="break-all">变更文件 {entry.patchFile}</p>}
			{entry.error && entry.history.at(-1)?.error !== entry.error && <p role="alert">{entry.error}</p>}
			{!owner.readOnly && (
				<fieldset disabled={busy} className="my-2 space-y-2">
					{entry.approval && (
						<div>
							<pre className="whitespace-pre-wrap break-all">{entry.approval.command}</pre>
							<Button size="sm" onClick={() => void run("approve", true)}>
								允许此次命令
							</Button>
							<Button size="sm" onClick={() => void run("approve", false)}>
								拒绝
							</Button>
						</div>
					)}
					{running ? (
						<Button size="sm" onClick={() => void run("cancel")}>
							停止
						</Button>
					) : entry.released ? (
						<p>执行快照已释放，历史报告保留。</p>
					) : (
						entry.nativeId && (
							<>
								<textarea
									className={field}
									placeholder="使用原设备和原生会话继续"
									value={text}
									onChange={(e) => setText(e.currentTarget.value)}
								/>
								<Button size="sm" disabled={!text.trim()} onClick={() => void run("continue")}>
									恢复并追问
								</Button>
							</>
						)
					)}
					{isSide && (entry.report || entry.history.some((turn) => turn.report)) && (
						<Button size="sm" onClick={() => void run("report")}>
							回报创建者
						</Button>
					)}
				</fieldset>
			)}
			{notice && <p>{notice}</p>}
		</details>
	);
}

export function ExternalSessionsPanel(owner: Owner) {
	const { workspaceId, taskId, incarnation } = owner;
	const [deviceNames, setDeviceNames] = useState<Record<string, string>>({});
	const [records, setRecords] = useState<Entry[]>([]);
	const [error, setError] = useState("");
	const [revision, setRevision] = useState(0);
	const [compose, setCompose] = useState(false);
	const refresh = () => setRevision((previous) => previous + 1);
	useEffect(() => {
		let active = true;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const load = async () => {
			try {
				const result = await getRuntimeTrpcClient(workspaceId).runtime.externalDelegation.query({
					action: "list",
					taskId,
					incarnation,
				});
				if (!active || result.action !== "list") return;
				setRecords(result.records);
				setError("");
				if (!owner.readOnly)
					timer = setTimeout(load, result.records.some((r) => r.status === "running") ? 2500 : 15000);
			} catch (e) {
				if (active) setError(message(e));
			}
		};
		const created = () => setRevision((previous) => previous + 1);
		window.addEventListener("external-session-created", created);
		void load();
		void (async () => {
			try {
				const choices = await getRuntimeTrpcClient(workspaceId).runtime.externalDelegation.query({
					taskId,
					action: "targets",
				});
				if (active && choices.action === "targets")
					setDeviceNames(Object.fromEntries(choices.targets.map((d) => [d.id, d.name])));
			} catch {
				/* 离线时仍可按稳定 ID 识别执行设备。 */
			}
		})();
		return () => {
			active = false;
			window.removeEventListener("external-session-created", created);
			clearTimeout(timer);
		};
	}, [workspaceId, taskId, incarnation, revision, owner.readOnly]);
	return (
		<div className="px-1">
			{!owner.readOnly && (
				<Button variant="ghost" size="sm" onClick={() => setCompose((v) => !v)}>
					{compose ? "收起委派" : "委派"}
				</Button>
			)}
			<Button variant="ghost" size="sm" onClick={refresh}>
				刷新外部会话
			</Button>
			{compose && !owner.readOnly && (
				<ExternalSessionForm
					{...owner}
					onCreated={() => {
						setCompose(false);
						refresh();
					}}
				/>
			)}
			{error && <p className="text-xs">{error}</p>}
			{records.map((entry) => (
				<ExternalSession
					deviceName={deviceNames[entry.executionInstance ?? ""]}
					key={entry.id}
					entry={entry}
					owner={owner}
					refresh={refresh}
				/>
			))}
		</div>
	);
}
