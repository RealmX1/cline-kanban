import { createContext, useCallback, useContext, useLayoutEffect, useRef } from "react";

// 页面仍挂载时，文档的 visibilityState 只说明标签页可见，不能代替前台页面。
export const PageActive = createContext(true);
export function usePageActive() {
	return useContext(PageActive);
}

// 原生模态层之外的节点会被浏览器设为 inert；驾驶舱自己的浮层应挂在该层内。
export const PagePortal = createContext<HTMLElement | null>(null);
export function usePagePortal() {
	return useContext(PagePortal);
}

// popstate 回调触发时 React 可能仍持有上一页的可见性。
export function isCockpitLocation() {
	return typeof location !== "undefined" && new URLSearchParams(location.search).get("view") === "cockpit";
}

// 原生 popstate 的不同监听之间可能已经完成一次 React 渲染。切回前台只恢复写权限，
// 不能因此触发旧项目、旧选卡回写地址，必须先由各自的监听读取本次历史目标。
export function useCanWriteBoardLocation() {
	const active = usePageActive();
	const activeRef = useRef(active);
	useLayoutEffect(() => {
		activeRef.current = active;
	}, [active]);
	return useCallback(() => activeRef.current && typeof window !== "undefined" && !isCockpitLocation(), []);
}
