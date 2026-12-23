import {
	type MouseEventHandler,
	type PointerEventHandler,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
} from "react";

import { useUnmount } from "@/utils/react-use";

/** 按住多久才开始连发。短于此的按压只算单次点按，避免正常点击被判成长按。 */
const AUTO_REPEAT_INITIAL_DELAY_MS = 400;
/** 连发间隔。物理键盘常见 30-50ms；这里略慢，因为每次都要往 PTY 发一次并等 TUI 重绘。 */
const AUTO_REPEAT_INTERVAL_MS = 60;

export interface AutoRepeatingPressBindings {
	onPointerDown: PointerEventHandler<HTMLElement>;
	onPointerUp: PointerEventHandler<HTMLElement>;
	onPointerCancel: PointerEventHandler<HTMLElement>;
	onLostPointerCapture: PointerEventHandler<HTMLElement>;
	onPointerLeave: PointerEventHandler<HTMLElement>;
	onClick: MouseEventHandler<HTMLElement>;
	onContextMenu: MouseEventHandler<HTMLElement>;
}

interface UseAutoRepeatingPressInput {
	onPress: () => void;
	/** 关掉时退化为「只在按下瞬间触发一次」。破坏性或不可逆的键不该连发。 */
	isAutoRepeatEnabled: boolean;
	/**
	 * 可选长按第二动作（与 `isAutoRepeatEnabled` 互斥）：
	 * 传入后短按推迟到 `pointerup`（按住 `< longPressDelayMs`）触发 `onPress`，
	 * 按住满 `longPressDelayMs` 立即触发 `onLongPress` 且抬手不再补发 `onPress`。
	 */
	onLongPress?: () => void;
	/** 触发 `onLongPress` 的阈值，默认 400ms（与连发起步延迟一致）。 */
	longPressDelayMs?: number;
	/** 通知调用方长按第二动作的激活视觉态（触发时置 true，抬手/取消/卸载时置 false）。 */
	onLongPressActivatedChange?: (activated: boolean) => void;
	/**
	 * 目标会话或交互资格变化时的复位键（例如 `taskId` / `terminalInputTargetIdentity` / `disabled` / `isInteractive`）。
	 * 变化时立即中止尚未结束的按压与长按计时器，避免按住跨会话切换后向新会话误投递按键。
	 */
	resetKey?: string | number | boolean;
}

/**
 * 把这一次按压期间的所有指针事件钉在按下时的那个元素上，指针滑出元素边界也照常投递。
 *
 * 返回是否真的建立了捕获。两种情况会失败，调用方必须能分辨：
 * 1. 运行环境根本没实现该 API（jsdom 就没有），此时不能假装捕获成立；
 * 2. `pointerId` 已经不是活跃指针，浏览器按规范抛 `NotFoundError`。
 * 捕获不成立时，指针可能在元素外抬起、`pointerup` 永远不会送达本元素，
 * 因此调用方必须退回「离开元素即停止」的保守兜底，否则连发会失控。
 */
function tryCapturePointerForPressDuration(element: HTMLElement, pointerId: number): boolean {
	if (typeof element.setPointerCapture !== "function") {
		return false;
	}
	try {
		element.setPointerCapture(pointerId);
		return true;
	} catch {
		return false;
	}
}

/**
 * 把一个按钮变成「按下即触发、按住则连发」或「短按主动作、长按次动作」的键。
 *
 * - 连发/单发模式（未传 `onLongPress`）：`pointerdown` 立即触发，按住 400ms 后连发；
 * - 双态模式（传入 `onLongPress`）：`pointerdown` 只启动长按计时器，未满阈值抬手（`pointerup`）发短按，
 *   按满阈值立即触发 `onLongPress` 并吞掉后续抬手，捕获中断/系统取消/切会话/失焦则静默放弃（避免发游离短按）。
 *
 * 重复触发用 `didPointerSequenceHandlePress` + 指针点击来源判断（`event.detail > 0 || Boolean(pointerType)`）
 * 挡掉——与 `useAcceleratingMouseWheelScrollPress` 保持一致：
 * - 真机触屏浏览器（尤其是 iOS Safari / WKWebView 跨进程 IPC 与 Android WebView）补发的合成 `click`
 *   可能与 `pointerup` 分属不同宏任务，绝不能靠 `setTimeout(..., 0)` 提前清空标志，否则会误发双次或掐断双 Esc；
 * - 物理键盘（Enter / Space）与屏幕阅读器（VoiceOver / TalkBack）激活派发的合成 `click` 既无 `detail > 0`
 *   又无 `pointerType`，即使此前因窗口失焦/切后台未收到 `pointerup` 也能立即放行，绝不吞掉无障碍首次激活。
 *
 * 触屏上还必须压掉长按的系统行为：`onContextMenu` 挡住长按弹出的上下文菜单/文本放大镜，
 * 否则手指刚按住到阈值，系统菜单就盖上来了。
 *
 * 按住期间用 `setPointerCapture` 捕获指针，否则在约 40×36px 的虚拟键帽上手指轻微位移就会越出键面、
 * 提前触发 `pointerleave` 掐断长按。捕获成立后停止条件只认 `pointerup` / `pointercancel` /
 * `lostpointercapture`；捕获不成立时才退回「离开元素即停止」的兜底（见
 * `tryCapturePointerForPressDuration`）。
 */
export function useAutoRepeatingPress({
	onPress,
	isAutoRepeatEnabled,
	onLongPress,
	longPressDelayMs = AUTO_REPEAT_INITIAL_DELAY_MS,
	onLongPressActivatedChange,
	resetKey,
}: UseAutoRepeatingPressInput): AutoRepeatingPressBindings {
	const initialDelayTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const repeatIntervalTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
	const didPointerSequenceHandlePressRef = useRef(false);
	// 当前正在按住的主指针 ID；非 null 期间拒绝其他指针并只接受同一指针的抬起/取消，防止多指串扰。
	const activePointerIdRef = useRef<number | null>(null);
	// 本次按压是否真的拿到了指针捕获。只有拿到了，才可以无视 pointerleave 继续等待/连发。
	const didCapturePointerForCurrentPressRef = useRef(false);
	// 双态模式下记录是否有一轮尚未结束的指针按压、以及是否已经触发过长按第二动作。
	const isDualActionPointerPressActiveRef = useRef(false);
	const didLongPressFireForCurrentPressRef = useRef(false);
	// 回调通常是每次渲染新建的闭包；存进 ref 让定时器始终调到最新的一份，又不必重建定时器。
	const onPressRef = useRef(onPress);
	onPressRef.current = onPress;
	const onLongPressRef = useRef(onLongPress);
	onLongPressRef.current = onLongPress;
	const onLongPressActivatedChangeRef = useRef(onLongPressActivatedChange);
	onLongPressActivatedChangeRef.current = onLongPressActivatedChange;

	const clearPendingTimers = useCallback(() => {
		if (initialDelayTimerRef.current !== null) {
			clearTimeout(initialDelayTimerRef.current);
			initialDelayTimerRef.current = null;
		}
		if (repeatIntervalTimerRef.current !== null) {
			clearInterval(repeatIntervalTimerRef.current);
			repeatIntervalTimerRef.current = null;
		}
	}, []);

	// 中止尚未抬手的按压（捕获被夺走、无捕获离面、切换会话、窗口失焦/切后台）：
	// 立即清掉计时器与视觉态，并保留 `didPointerSequenceHandlePressRef` 直到浏览器补发的指针 click 到达
	// （无 pointer 特征的键盘/读屏 click 不会被此标志拦截）。
	const abortActivePress = useCallback(() => {
		activePointerIdRef.current = null;
		isDualActionPointerPressActiveRef.current = false;
		didLongPressFireForCurrentPressRef.current = false;
		didCapturePointerForCurrentPressRef.current = false;
		clearPendingTimers();
		onLongPressActivatedChangeRef.current?.(false);
	}, [clearPendingTimers]);

	const previousResetKeyRef = useRef(resetKey);
	useLayoutEffect(() => {
		if (previousResetKeyRef.current === resetKey) {
			return;
		}
		previousResetKeyRef.current = resetKey;
		if (activePointerIdRef.current !== null || isDualActionPointerPressActiveRef.current) {
			abortActivePress();
		}
	}, [resetKey, abortActivePress]);

	useEffect(() => {
		const handleWindowBlur = () => {
			if (activePointerIdRef.current !== null || isDualActionPointerPressActiveRef.current) {
				abortActivePress();
			}
		};
		const handleVisibilityChange = () => {
			if (document.visibilityState === "hidden") {
				handleWindowBlur();
			}
		};
		window.addEventListener("blur", handleWindowBlur);
		document.addEventListener("visibilitychange", handleVisibilityChange);
		return () => {
			window.removeEventListener("blur", handleWindowBlur);
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		};
	}, [abortActivePress]);

	useUnmount(() => {
		clearPendingTimers();
	});

	const handlePointerDown = useCallback<PointerEventHandler<HTMLElement>>(
		(event) => {
			// 主键/主指以外的按压（右键、多指并发）不触发，避免误发或覆盖当前活跃按压。
			if (event.button !== 0 || event.isPrimary === false || activePointerIdRef.current !== null) {
				return;
			}
			activePointerIdRef.current = event.pointerId;
			didPointerSequenceHandlePressRef.current = true;
			didCapturePointerForCurrentPressRef.current = tryCapturePointerForPressDuration(
				event.currentTarget,
				event.pointerId,
			);
			clearPendingTimers();

			if (onLongPressRef.current) {
				isDualActionPointerPressActiveRef.current = true;
				didLongPressFireForCurrentPressRef.current = false;
				onLongPressActivatedChangeRef.current?.(false);
				initialDelayTimerRef.current = setTimeout(() => {
					initialDelayTimerRef.current = null;
					if (!isDualActionPointerPressActiveRef.current) {
						return;
					}
					didLongPressFireForCurrentPressRef.current = true;
					onLongPressActivatedChangeRef.current?.(true);
					onLongPressRef.current?.();
				}, longPressDelayMs);
				return;
			}

			onPressRef.current();
			if (!isAutoRepeatEnabled) {
				return;
			}
			initialDelayTimerRef.current = setTimeout(() => {
				initialDelayTimerRef.current = null;
				repeatIntervalTimerRef.current = setInterval(() => {
					onPressRef.current();
				}, AUTO_REPEAT_INTERVAL_MS);
			}, AUTO_REPEAT_INITIAL_DELAY_MS);
		},
		[clearPendingTimers, isAutoRepeatEnabled, longPressDelayMs],
	);

	// 正常抬手：双态模式若未触发长按则在此发送短按；连发/单发模式仅清理定时器。
	const handlePointerUp = useCallback<PointerEventHandler<HTMLElement>>(
		(event) => {
			if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) {
				return;
			}
			const shouldFireShortPress =
				isDualActionPointerPressActiveRef.current && !didLongPressFireForCurrentPressRef.current;
			activePointerIdRef.current = null;
			isDualActionPointerPressActiveRef.current = false;
			didLongPressFireForCurrentPressRef.current = false;
			didCapturePointerForCurrentPressRef.current = false;
			clearPendingTimers();
			onLongPressActivatedChangeRef.current?.(false);
			if (shouldFireShortPress) {
				onPressRef.current();
			}
		},
		[clearPendingTimers],
	);

	// 系统取消：指针已被系统终结，规范保证不会补发 click，直接复位全部状态且不发短按。
	const handlePointerCancel = useCallback<PointerEventHandler<HTMLElement>>(
		(event) => {
			if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) {
				return;
			}
			didPointerSequenceHandlePressRef.current = false;
			abortActivePress();
		},
		[abortActivePress],
	);

	// 捕获被夺走：手指可能仍按在屏幕上，中止按压并保留 click 抑制避免回落松手误触。
	const handleLostPointerCapture = useCallback<PointerEventHandler<HTMLElement>>(
		(event) => {
			if (activePointerIdRef.current === null || event.pointerId !== activePointerIdRef.current) {
				return;
			}
			abortActivePress();
		},
		[abortActivePress],
	);

	const handlePointerLeave = useCallback<PointerEventHandler<HTMLElement>>(
		(event) => {
			// 捕获成立时，指针滑出键面只是按住期间的正常抖动，长按/连发必须继续；真正的结束由
			// pointerup / pointercancel / lostpointercapture 负责。
			if (
				didCapturePointerForCurrentPressRef.current ||
				activePointerIdRef.current === null ||
				event.pointerId !== activePointerIdRef.current
			) {
				return;
			}
			abortActivePress();
		},
		[abortActivePress],
	);

	const handleClick = useCallback<MouseEventHandler<HTMLElement>>((event) => {
		// Chrome 触屏合成 click 的 detail 可能为 0，但仍带 pointerType；与滚轮按键一致，
		// 只有具备指针来源特征的 click 才视作 pointer 序列的补发并吞掉，绝不拦截键盘/读屏激活。
		const nativePointerType = (event.nativeEvent as PointerEvent).pointerType;
		const isPointerGeneratedClick = event.detail > 0 || Boolean(nativePointerType);
		if (didPointerSequenceHandlePressRef.current && isPointerGeneratedClick) {
			if (activePointerIdRef.current === null) {
				didPointerSequenceHandlePressRef.current = false;
			}
			return;
		}
		didPointerSequenceHandlePressRef.current = false;
		// 走到这里说明是键盘（Enter / Space）或屏幕阅读器激活的合成 click。
		event.preventDefault();
		onPressRef.current();
	}, []);

	const handleContextMenu = useCallback<MouseEventHandler<HTMLElement>>((event) => {
		event.preventDefault();
	}, []);

	return {
		onPointerDown: handlePointerDown,
		onPointerUp: handlePointerUp,
		onPointerCancel: handlePointerCancel,
		onLostPointerCapture: handleLostPointerCapture,
		onPointerLeave: handlePointerLeave,
		onClick: handleClick,
		onContextMenu: handleContextMenu,
	};
}
