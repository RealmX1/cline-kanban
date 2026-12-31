import { GlobalWorkerOptions, getDocument, type PDFDocumentProxy, type RenderTask } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

GlobalWorkerOptions.workerSrc = worker;
export default function TaskPdfReader({ url, tag }: { url: string; tag: string }) {
	const [pdf, setPdf] = useState<PDFDocumentProxy>();
	const [error, setError] = useState(false);
	const [page, setPage] = useState(1);
	const [zoom, setZoom] = useState(100);
	const canvas = useRef<HTMLCanvasElement>(null);
	useEffect(() => {
		const assets = new URL(import.meta.env.DEV ? "/node_modules/pdfjs-dist/" : "/pdfjs/", window.location.href);
		const task = getDocument({
			cMapUrl: new URL("cmaps/", assets).href,
			cMapPacked: true,
			standardFontDataUrl: new URL("standard_fonts/", assets).href,
			wasmUrl: new URL("wasm/", assets).href,
			url,
			httpHeaders: tag ? { "If-Match": tag } : undefined,
			disableStream: true,
			disableAutoFetch: true,
			isEvalSupported: false,
		});
		let active = true;
		void task.promise.then(
			(doc) => {
				if (active) setPdf(doc);
			},
			() => {
				if (active) setError(true);
			},
		);
		return () => {
			active = false;
			void task.destroy();
		};
	}, [url, tag]);
	useEffect(() => {
		if (!pdf) return;
		let active = true;
		let render: RenderTask | undefined;
		void pdf
			.getPage(page)
			.then(async (sheet) => {
				const node = canvas.current;
				if (!node || !active) return;
				const base = sheet.getViewport({ scale: 1 });
				const viewport = sheet.getViewport({
					scale: Math.min((2 * zoom) / 100, Math.sqrt(12000000 / (base.width * base.height))),
				});
				node.style.maxWidth = `${(base.width * zoom) / 100}px`;
				node.width = viewport.width;
				node.height = viewport.height;
				render = sheet.render({ canvas: node, viewport });
				await render.promise;
				sheet.cleanup();
			})
			.catch(() => {
				if (active) setError(true);
			});
		return () => {
			active = false;
			render?.cancel();
		};
	}, [pdf, page, zoom]);
	if (error) return <p role="alert">PDF 加载失败，请刷新或下载原文件。</p>;
	if (!pdf) return <p role="status">正在载入 PDF…</p>;
	return (
		<>
			<div className="flex flex-wrap items-center gap-2 text-xs">
				<Button size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
					上一页
				</Button>
				{page} / {pdf.numPages}
				<Button size="sm" disabled={page >= pdf.numPages} onClick={() => setPage(page + 1)}>
					下一页
				</Button>
				<Button size="sm" onClick={() => setZoom(Math.max(25, zoom - 25))}>
					缩小
				</Button>
				{zoom}%
				<Button size="sm" onClick={() => setZoom(Math.min(400, zoom + 25))}>
					放大
				</Button>
			</div>
			<div className="overflow-auto">
				<canvas ref={canvas} className="mx-auto" style={{ width: `${zoom}%` }} />
			</div>
		</>
	);
}
