import * as Popover from "@radix-ui/react-popover";
import { ArrowDown, ArrowUp, Check, Copy, GitFork, PackageCheck, PackageSearch } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { cn } from "@/components/ui/cn";
import { KANBAN_DEV_PROJECT_GITHUB_SLUG } from "@/config/issue-reporting-urls";
import { getRuntimeTrpcClient } from "@/runtime/trpc-client";
import type { LocalDeploymentStatusSnapshot, RuntimeProjectSummary } from "@/runtime/types";
import { extractGitHubOwnerRepoSlug } from "@/utils/git-remote-url-slug";
import { writeTextToSystemClipboardWithInsecureContextFallback } from "@/utils/write-text-to-system-clipboard-with-insecure-context-fallback";

export function describeDeployment(status: LocalDeploymentStatusSnapshot | null) {
	const muted = "text-text-tertiary";
	if (!status?.deployment) return { label: "部署未确认", color: muted };
	if (!status.green) return { label: "水位未知", color: muted };
	return describeDistance(status.distance);
}

type Distance = LocalDeploymentStatusSnapshot["distance"];
function Delta({ distance }: { distance: Distance }) {
	const { color } = describeDistance(distance);
	const Icon =
		distance?.ahead && distance.behind ? GitFork : distance?.ahead ? ArrowUp : distance?.behind ? ArrowDown : Check;
	return (
		<span className={cn("inline-flex items-center gap-0.5", color)}>
			{distance ? (
				<>
					<Icon size={12} aria-hidden />
					{distance.ahead && distance.behind
						? distance.ahead + "/" + distance.behind
						: distance.ahead || distance.behind || null}
				</>
			) : (
				"?"
			)}
		</span>
	);
}
function comparison(distance: Distance, label: string) {
	return distance?.ahead && distance.behind ? "分叉 · 领先 " + distance.ahead + " / 落后 " + distance.behind : label;
}
function describeDistance(delta: Distance) {
	const muted = "text-text-tertiary";
	if (!delta) return { label: "差距未知", color: muted };
	if (delta.ahead && delta.behind) return { label: "分叉", color: "text-status-orange" };
	if (delta.behind) return { label: `落后 ${delta.behind}`, color: "text-status-orange" };
	if (delta.ahead) return { label: `领先 ${delta.ahead}`, color: "text-status-blue" };
	return { label: "已追平", color: "text-status-green" };
}

function Commit({ label, commit, date }: { label: string; commit?: string; date?: string }) {
	const [result, setResult] = useState("");
	useEffect(() => {
		if (!result) return;
		const timer = window.setTimeout(() => setResult(""), 1600);
		return () => window.clearTimeout(timer);
	}, [result]);
	return (
		<div className="space-y-1">
			<div className="flex items-center justify-between gap-2">
				<strong className="font-medium">{label}</strong>
				<span className="text-text-tertiary">{date ? new Date(date).toLocaleString("zh-CN") : "未确认"}</span>
			</div>
			{commit ? (
				<button
					type="button"
					className="flex w-full cursor-pointer items-center gap-2 rounded bg-surface-1 p-2 text-left text-text-secondary hover:text-text-primary"
					aria-label={`复制${label} SHA`}
					onClick={() =>
						void writeTextToSystemClipboardWithInsecureContextFallback(commit).then(
							() => setResult("已复制"),
							() => setResult("复制失败"),
						)
					}
				>
					<code className="min-w-0 flex-1 select-text break-all">{commit}</code>
					{result ? <span role="status">{result}</span> : <Copy size={13} />}
				</button>
			) : null}
		</div>
	);
}

export function LocalDeploymentStatus({ projects }: { projects: RuntimeProjectSummary[] }) {
	const scope = useMemo(
		() =>
			JSON.stringify(
				projects
					.filter(
						(project) =>
							!project.owningPeerKanbanInstance &&
							extractGitHubOwnerRepoSlug(project.gitRemoteOriginUrl) === KANBAN_DEV_PROJECT_GITHUB_SLUG,
					)
					.map(({ id }) => id)
					.sort(),
			),
		[projects],
	);
	const reload = useRef<() => void>(() => {});
	const [snapshot, setSnapshot] = useState<{ scope: string; value: LocalDeploymentStatusSnapshot | null }>();
	useEffect(() => {
		const ids: string[] = JSON.parse(scope);
		if (!ids.length) return;
		let active = true;
		let pending = false;
		let refreshAfterPending = false;
		const refresh = async (force = false) => {
			if (document.hidden) return;
			if (pending) {
				refreshAfterPending ||= force;
				return;
			}
			pending = true;
			try {
				const candidates = await Promise.all(
					ids.map(async (id) => {
						try {
							return await getRuntimeTrpcClient(id).runtime.getLocalDeploymentStatus.query({ refresh: force });
						} catch {
							return null;
						}
					}),
				);
				// 同源的多个工作区可能有各自的水位。仅采用能证明部署归属的那一份。
				const matches = candidates.filter((candidate) => candidate?.deployment);
				const available = candidates.find((candidate) => candidate != null);
				const value =
					matches.length === 1
						? matches[0]
						: candidates.length === 1
							? candidates[0]
							: available
								? {
										...available,
										originMain: null,
										greenDistance: null,
										deployment: null,
										green: null,
										distance: null,
									}
								: null;
				if (active) setSnapshot({ scope, value: value ?? null });
			} finally {
				pending = false;
				if (active && refreshAfterPending) {
					refreshAfterPending = false;
					void refresh(true);
				}
			}
		};
		const tick = () => void refresh();
		reload.current = () => void refresh(true);
		tick();
		const timer = window.setInterval(tick, 60_000);
		document.addEventListener("visibilitychange", tick);
		return () => {
			active = false;
			reload.current = () => {};
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", tick);
		};
	}, [scope]);
	const status = snapshot?.scope === scope ? snapshot.value : null;
	const { label, color } = describeDeployment(status);
	const commit = status?.deployment?.commit;
	const delta = status?.distance;
	const origin = status?.originMain;
	const remoteDelta = origin && status?.green ? (status.greenDistance ?? null) : null;
	const remoteDescription = "绿水位相对 origin/main " + comparison(remoteDelta, describeDistance(remoteDelta).label);
	const localDescription = "本机相对绿水位 " + comparison(delta ?? null, label);
	const iconColor =
		origin?.stale || remoteDelta?.behind || delta?.behind
			? "text-status-orange"
			: !remoteDelta || !delta
				? "text-text-tertiary"
				: remoteDelta.ahead
					? "text-status-blue"
					: color;
	const title = [
		"origin/main " + (origin?.commit.slice(0, 7) ?? "未知") + (origin?.stale ? "（已过期）" : ""),
		remoteDescription,
		localDescription,
	].join(" · ");
	return (
		<Popover.Root
			onOpenChange={(open) => {
				if (open) reload.current();
			}}
		>
			<Popover.Trigger asChild>
				<button
					type="button"
					aria-label={title}
					title={title}
					data-verification-anchor="local-deployment-status"
					className={cn(
						"inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md border border-border px-2 text-xs whitespace-nowrap tabular-nums hover:bg-surface-3 max-[769px]:size-11",
						iconColor,
					)}
				>
					{commit ? <PackageCheck size={15} /> : <PackageSearch size={15} />}
					<span className="inline-flex items-center gap-1 text-text-secondary max-[769px]:hidden">
						<span>origin/main</span>
						<code className="hidden xl:inline">{origin?.commit.slice(0, 7) ?? "?"}</code>
						{origin?.stale && <span className="text-status-orange">已过期</span>}
						<span className="border-l border-border pl-1">绿</span>
						<Delta distance={remoteDelta} />
						<span className="border-l border-border pl-1">本机</span>
						<Delta distance={delta ?? null} />
					</span>
				</button>
			</Popover.Trigger>
			<Popover.Portal>
				<Popover.Content
					align="start"
					sideOffset={6}
					collisionPadding={10}
					aria-label="本机部署详情"
					className="z-50 w-96 max-w-[calc(100vw-20px)] space-y-3 rounded-lg border border-border-bright bg-surface-2 p-4 text-xs text-text-primary shadow-lg"
				>
					<div className="flex items-center justify-between">
						<strong>本机 Kanban {status?.packageVersion}</strong>
						<span className="text-text-tertiary">
							{origin?.stale ? "远端观测已过期" : "远端观测 / 验证 / 部署时间"}
						</span>
					</div>
					<Commit
						key={"origin-" + origin?.commit}
						label="origin/main"
						commit={origin?.commit}
						date={origin?.observedAtIso}
					/>
					<p className={describeDistance(remoteDelta).color}>{remoteDescription}</p>
					<Commit
						key={"green-" + status?.green?.commit}
						label="main 绿水位"
						commit={status?.green?.commit}
						date={status?.green?.verifiedAtIso}
					/>
					<p className={color}>{localDescription}</p>
					<Commit key={commit} label="运行中的部署" commit={commit} date={status?.deployment?.deployedAtIso} />
					<p className="text-text-tertiary">
						{scope === "[]"
							? "未找到本机 Kanban 源码项目"
							: !status
								? "暂时无法读取本机部署信息"
								: `${status.platformKey} · ${!commit ? "未能将当前运行入口与唯一的部署记录对应" : !status.green ? "暂无有效绿水位" : !origin ? "远端版本未知" : origin.stale ? "仅按上次远端观测比较" : !remoteDelta || !delta ? "本机提交历史不足以比较" : "按提交数比较"}`}
					</p>
				</Popover.Content>
			</Popover.Portal>
		</Popover.Root>
	);
}
