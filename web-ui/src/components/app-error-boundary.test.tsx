import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { AppErrorBoundary } from "./app-error-boundary";

it("渲染失败后显示本地错误页，重试重新挂载子树", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const host = document.createElement("div");
	const root = createRoot(host);
	const error = new Error("render failed");
	let broken = true;
	function Child() {
		if (broken) throw error;
		return <div>recovered</div>;
	}
	const suppressExpectedError = (event: ErrorEvent) => {
		if (event.error === error) event.preventDefault();
	};
	window.addEventListener("error", suppressExpectedError);
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		await act(async () => {
			root.render(
				<AppErrorBoundary>
					<Child />
				</AppErrorBoundary>,
			);
		});
		const fallback = host.querySelector('[data-verification-anchor="app-error-boundary-fallback"]');
		expect(fallback?.textContent).toContain(error.message);
		const retry = Array.from(host.querySelectorAll("button")).find((button) => button.textContent === "Try again");
		expect(retry).toBeDefined();
		broken = false;
		await act(async () => retry?.click());
		expect(host.textContent).toBe("recovered");
	} finally {
		log.mockRestore();
		window.removeEventListener("error", suppressExpectedError);
		await act(async () => root.unmount());
		vi.unstubAllGlobals();
	}
});
