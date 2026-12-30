import { showAppToast } from "@/components/app-toaster";
import { isCockpitLocation as isCockpit } from "@/hooks/use-page-activity";

const channelName = "kanban-cockpit-window";
const prefix = "kanban-cockpit-";
let detached: Window | null = null;
let retainedUrl: string | undefined;

export function openCockpit(href: string) {
	const destination = retainedUrl ? new URL(retainedUrl) : new URL(href, location.href);
	destination.pathname = location.pathname;
	history.pushState({ fromBoard: true, boardUrl: location.href }, "", destination);
	retainedUrl = location.href;
	window.dispatchEvent(new Event("open-cockpit"));
}

export function replaceCockpitLocation(href: string) {
	if (!isCockpit()) return;
	history.replaceState(history.state, "", href);
	retainedUrl = location.href;
}

export function changedCockpitTarget() {
	const changed = !retainedUrl || new URL(retainedUrl).search !== location.search;
	retainedUrl = location.href;
	return changed;
}

export function forgetCockpit() {
	retainedUrl = undefined;
}

export { isCockpit };

export function isDetached() {
	return !!window.opener && window.name.startsWith(prefix);
}

// 只找当前看板亲自弹出的同源窗口。刷新主页面后，子窗口仍持有原来的 opener。
export function trackCockpitWindow() {
	if (!isCockpit() && isDetached()) window.name = "";
	const channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(channelName);
	function announce() {
		if (isDetached() && isCockpit() && !window.opener.closed) window.opener.postMessage(channelName, location.origin);
	}
	function handBackDraft() {
		// 弹出时浏览器复制 sessionStorage。关闭时归还草稿与待核对请求号，避免重复提交。
		if (!isDetached() || !isCockpit() || window.opener.closed) return;
		try {
			const parent: Window = window.opener;
			if (
				parent.location.origin !== location.origin ||
				new URL(parent.location.href).searchParams.get("view") === "cockpit"
			)
				return;
			const keys = new Set([...Object.keys(sessionStorage), ...Object.keys(parent.sessionStorage)]);
			for (const key of keys) {
				if (!["chief-embedded-", "cockpit.peer.", "cockpit.request."].some((prefix) => key.startsWith(prefix)))
					continue;
				const value = sessionStorage.getItem(key);
				if (value === null) parent.sessionStorage.removeItem(key);
				else parent.sessionStorage.setItem(key, value);
			}
		} catch {
			/* 父窗口已离开或禁用了存储。 */
		}
	}
	function register(event: MessageEvent) {
		if (
			event.origin !== location.origin ||
			event.data !== channelName ||
			!event.source ||
			!("opener" in event.source)
		)
			return;
		const child = event.source;
		try {
			if (child.opener === window && child.name.startsWith(prefix)) detached = child;
		} catch {
			/* 子窗口已离开看板。 */
		}
	}
	window.addEventListener("pagehide", handBackDraft);
	window.addEventListener("message", register);
	window.addEventListener("pageshow", announce);
	channel?.addEventListener("message", announce);
	if (!isDetached()) channel?.postMessage("locate");
	announce();
	return () => {
		channel?.close();
		window.removeEventListener("pagehide", handBackDraft);
		window.removeEventListener("message", register);
		window.removeEventListener("pageshow", announce);
	};
}

export function focusCockpit() {
	try {
		if (
			detached &&
			!detached.closed &&
			(detached.location.href === "about:blank" ||
				new URL(detached.location.href).searchParams.get("view") === "cockpit")
		) {
			detached.focus();
			// 浏览器可忽略 focus()。不要用再次导航的方式抢焦点或重置另一屏。
			const target = detached;
			window.setTimeout(() => {
				if (target === detached && !target.closed && document.hasFocus())
					showAppToast(
						{ message: "驾驶舱已在独立窗口打开，可从系统窗口列表切换。", timeout: 2400 },
						"cockpit-window",
					);
			}, 450);
			return true;
		}
	} catch {
		/* 已跳到其他来源，不再复用。 */
	}
	detached = null;
	return false;
}

export function returnToBoard(transferToWindow = false) {
	if (history.state?.fromBoard) {
		// 已移交独立窗口，不让浏览器前进键重新载入同一个驾驶舱。
		if (transferToWindow && history.state.boardUrl) history.replaceState(null, "", history.state.boardUrl);
		history.back();
	} else {
		history.replaceState(null, "", location.pathname);
		window.dispatchEvent(new Event("open-cockpit"));
	}
}

export function popOutCockpit() {
	if (!focusCockpit()) {
		const child = window.open(
			location.href,
			`${prefix}${crypto.getRandomValues(new Uint32Array(4)).join("-")}`,
			"popup=yes,width=1360,height=860,resizable=yes",
		);
		if (!child || child.closed) {
			showAppToast({ intent: "warning", message: "浏览器拦截了独立窗口。请允许此站点弹出窗口后重试。" });
			return;
		}
		detached = child;
	}
	// 所有权和 sessionStorage 草稿已移交给新窗口，父页不得继续持有旧实例。
	forgetCockpit();
	window.dispatchEvent(new Event("detach-cockpit"));
	returnToBoard(true);
}

export function closeDetached() {
	try {
		if (!isDetached() || window.opener.closed || window.opener.location.origin !== location.origin) return false;
		window.opener.focus();
		window.close();
		return true;
	} catch {
		return false;
	}
}
