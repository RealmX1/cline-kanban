import Prism from "prismjs";
import { type ComponentType, lazy, Suspense, useEffect, useMemo, useState } from "react";
import { resolvePrismGrammar, resolvePrismLanguage } from "@/components/shared/diff-renderer";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogHeader } from "@/components/ui/dialog";

const pdfModules = import.meta.glob<{ default: ComponentType<{ url: string; tag: string }> }>("./task-pdf-reader.tsx");
const PdfReader = lazy(() =>
	pdfModules["./task-pdf-reader.tsx"]!().catch(() => ({
		default: () => <p role="alert">无法加载 PDF 阅读器，请刷新页面或下载原文件。</p>,
	})),
);
const chunkSize = 64 * 1024;
const imageTypes: Record<string, string> = {
	png: "png",
	jpg: "jpeg",
	jpeg: "jpeg",
	gif: "gif",
	webp: "webp",
	avif: "avif",
	bmp: "bmp",
	ico: "x-icon",
};
type Page = { offset: number; line: number };
type Preview = { size: number; tag: string } & (
	| { kind: "text"; text: string; html: boolean; next?: Page }
	| { kind: "pdf" }
	| { kind: "image"; url: string }
	| { kind: "other"; reason: string }
);

async function loadPreview(
	url: string,
	path: string,
	page: Page,
	signal: AbortSignal,
	expectedTag?: string,
	interactive = false,
): Promise<Preview> {
	const headers = expectedTag ? { "If-Match": expectedTag } : undefined;
	const head = await fetch(url, { method: "HEAD", cache: "no-store", signal, headers });
	if (!head.ok)
		throw new Error(decodeURIComponent(head.headers.get("x-kanban-download-error") ?? "文件不可读，请刷新后重试。"));
	const size = Number(head.headers.get("content-length"));
	const tag = head.headers.get("etag") ?? "";
	const info = { size, tag };
	if (!Number.isSafeInteger(size) || size < 0 || !head.headers.has("content-length"))
		throw new Error("无法确认文件大小。");
	if (size === 0) return { ...info, kind: "text", text: "", html: false };
	const ext = /\.([a-z0-9]+)$/iu.exec(path)?.[1]?.toLowerCase() ?? "";
	if (ext === "pdf") return { ...info, kind: "pdf" };
	const image = Object.hasOwn(imageTypes, ext) ? imageTypes[ext] : null;
	const html = (ext === "html" || ext === "htm") && size <= 8 * 1024 * 1024;
	if (image && size > 32 * 1024 * 1024) return { ...info, kind: "other", reason: "图片超过预览大小，请下载原文件。" };
	const end = image || (html && interactive) ? size : Math.min(page.offset + chunkSize, size);
	const result = await fetch(url, {
		cache: "no-store",
		signal,
		headers: { Range: `bytes=${page.offset}-${end - 1}`, ...(tag ? { "If-Match": tag } : {}) },
	});
	if (
		result.status !== 206 ||
		Number(result.headers.get("content-length")) !== end - page.offset ||
		result.headers.get("content-range") !== `bytes ${page.offset}-${end - 1}/${size}`
	) {
		await result.body?.cancel();
		throw new Error("文件已变化或读取失败，请刷新后重试。");
	}
	const bytes = new Uint8Array(await result.arrayBuffer());
	signal.throwIfAborted();
	if (image)
		return { ...info, kind: "image", url: URL.createObjectURL(new Blob([bytes], { type: `image/${image}` })) };
	const unsupported: Preview = { ...info, kind: "other", reason: "二进制文件或非 UTF-8 编码，请下载原文件。" };
	if (bytes.includes(0)) return unsupported;
	let text: string;
	try {
		text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: end < size });
	} catch {
		return unsupported;
	}
	if (interactive && html) return { ...info, kind: "text", text, html };
	const lines = text.split("\n", 1025);
	if (lines.length > 1024) text = `${lines.slice(0, 1024).join("\n")}\n`;
	else if (end === size) return { ...info, kind: "text", text, html };
	// 尽量在完整行处分段，超长行保留整个已解码前缀。
	const last = text.lastIndexOf("\n");
	if (last > text.length / 2) text = text.slice(0, last + 1);
	const offset = page.offset + new TextEncoder().encode(text).length;
	if (offset === size) return { ...info, kind: "text", text, html };
	return {
		...info,
		kind: "text",
		text,
		html,
		next: {
			offset,
			line: page.line + text.split("\n").length - 1,
		},
	};
}

function Source({ path, text, line }: { path: string; text: string; line: number }) {
	const [wrap, setWrap] = useState(true);
	const [copy, setCopy] = useState("复制本页");
	const lines = useMemo(() => {
		const language = resolvePrismLanguage(path);
		const grammar = resolvePrismGrammar(language);
		if (!text) return null;
		return text
			.replace(/\n$/u, "")
			.split("\n")
			.map((value, index) => {
				const n = line + index;
				let markup: string | undefined;
				if (grammar && language && text.length <= chunkSize && value.length < 2000) {
					try {
						markup = Prism.highlight(value, grammar, language);
					} catch {
						/* 回退到纯文本。 */
					}
				}
				return (
					<div key={n} className="kb-diff-text flex">
						<span aria-hidden className="mr-3 w-12 shrink-0 select-none text-right text-text-tertiary">
							{n}
						</span>
						{markup ? (
							<span
								className={wrap ? "min-w-0 whitespace-pre-wrap" : "whitespace-pre"}
								dangerouslySetInnerHTML={{ __html: markup }}
							/>
						) : (
							<span className={wrap ? "min-w-0 whitespace-pre-wrap" : "whitespace-pre"}>{value}</span>
						)}
					</div>
				);
			});
	}, [text, path, line, wrap]);
	return (
		<>
			<div className="flex gap-1">
				<Button size="sm" variant="ghost" onClick={() => setWrap(!wrap)}>
					{wrap ? "取消换行" : "自动换行"}
				</Button>
				<Button
					size="sm"
					variant="ghost"
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(text);
							setCopy("已复制");
						} catch {
							setCopy("请手动复制");
						}
					}}
				>
					{copy}
				</Button>
			</div>
			<pre
				className={
					"min-h-0 flex-1 overflow-auto p-2 font-mono text-xs leading-5 " +
					(wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre")
				}
			>
				{lines}
			</pre>
		</>
	);
}

function HtmlPage({ text }: { text: string }) {
	// 外层只承载 srcdoc，限制内页自行导航。内页不继承看板的同源身份。
	const doc =
		"<!doctype html><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; base-uri 'none'; form-action 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:\"><meta name=\"referrer\" content=\"no-referrer\">" +
		text.replace(/^\uFEFF/u, "");
	return (
		<iframe
			className="min-h-0 w-full flex-1 border-0 bg-white"
			sandbox="allow-scripts"
			referrerPolicy="no-referrer"
			title="HTML 交互预览"
			srcDoc={
				'<!doctype html><meta http-equiv="Content-Security-Policy" content="frame-src \'none\'"><style>html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:none}</style><iframe sandbox="allow-scripts" srcdoc="' +
				doc.replaceAll("&", "&amp;").replaceAll('"', "&quot;") +
				'"></iframe>'
			}
		/>
	);
}

export function TaskFilePreview({
	url,
	path,
	onClose,
	onDownload,
	downloadError,
}: {
	url: string;
	path: string;
	onClose: () => void;
	onDownload: () => void;
	downloadError: string | null;
}) {
	const [pages, setPages] = useState<Page[]>([{ offset: 0, line: 1 }]);
	const page = pages[pages.length - 1]!;
	const [preview, setPreview] = useState<Preview>();
	const [error, setError] = useState("");
	const [naturalWidth, setNaturalWidth] = useState<number>();
	const [zoom, setZoom] = useState(100);
	const [showHtml, setShowHtml] = useState(false);
	const [tag, setTag] = useState<string>();
	useEffect(() => {
		const request = new AbortController();
		let objectUrl: string | undefined;
		setPreview(undefined);
		setError("");
		void loadPreview(url, path, showHtml ? { offset: 0, line: 1 } : page, request.signal, tag, showHtml).then(
			(value) => {
				if (value.kind === "image") objectUrl = value.url;
				if (!request.signal.aborted) setPreview(value);
				else if (objectUrl) URL.revokeObjectURL(objectUrl);
			},
			(reason) => {
				if (!request.signal.aborted) setError(reason instanceof Error ? reason.message : "预览失败");
			},
		);
		return () => {
			request.abort();
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		};
	}, [url, page, path, tag, showHtml]);
	return (
		<Dialog
			open
			expandable
			size="wide"
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
			contentClassName="min-[769px]:h-[85dvh] [&_h2]:min-w-0 [&_h2]:block [&_h2]:truncate"
		>
			<DialogHeader title={path} />
			<DialogBody className="flex flex-col overflow-hidden p-1">
				<div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border pb-1 text-xs">
					<Button variant="ghost" size="sm" onClick={onClose}>
						返回目录
					</Button>
					<Button
						variant="ghost"
						size="sm"
						onClick={() => {
							setPages([{ offset: 0, line: 1 }]);
							setTag(undefined);
							setShowHtml(false);
						}}
					>
						刷新
					</Button>
					{preview && <span>{preview.size.toLocaleString()} B</span>}
					{preview?.kind === "text" && preview.html && (
						<Button
							size="sm"
							onClick={() => {
								setTag(preview.tag);
								setShowHtml(!showHtml);
							}}
						>
							{showHtml ? "查看源码" : "交互预览"}
						</Button>
					)}
					{!showHtml && pages.length > 1 && (
						<Button size="sm" onClick={() => setPages(pages.slice(0, -1))}>
							上一段
						</Button>
					)}
					{preview?.kind === "text" && preview.next && (
						<Button
							size="sm"
							onClick={() => {
								if (preview.next) {
									setTag(preview.tag);
									setPages([...pages, preview.next]);
								}
							}}
						>
							下一段
						</Button>
					)}
					<Button variant="primary" size="sm" className="ml-auto" onClick={onDownload}>
						下载原文件
					</Button>
				</div>
				{downloadError && <p role="alert">{downloadError}</p>}
				{error ? (
					<p role="alert">{error}</p>
				) : !preview ? (
					<p role="status">正在读取文件…</p>
				) : preview.kind === "other" ? (
					<p>{preview.reason}</p>
				) : preview.kind === "pdf" ? (
					<Suspense fallback="加载 PDF…">
						<PdfReader url={url} tag={preview.tag} />
					</Suspense>
				) : preview.kind === "image" ? (
					<>
						<div>
							<Button size="sm" onClick={() => setZoom(Math.max(25, zoom - 25))}>
								缩小
							</Button>{" "}
							{zoom}%{" "}
							<Button size="sm" onClick={() => setZoom(Math.min(500, zoom + 25))}>
								放大
							</Button>
						</div>
						<div className="overflow-auto">
							<img
								src={preview.url}
								alt={path}
								className="mx-auto max-w-none"
								onLoad={(e) => setNaturalWidth(e.currentTarget.naturalWidth)}
								style={{ maxWidth: `${zoom}%`, width: naturalWidth ? (naturalWidth * zoom) / 100 : "auto" }}
								onError={() => setError("图片无法解码，请下载原文件。")}
							/>
						</div>
					</>
				) : preview.size === 0 ? (
					<p>空文件</p>
				) : preview.html && showHtml ? (
					<HtmlPage text={preview.text} />
				) : (
					<Source path={path} text={preview.text} line={page.line} />
				)}
			</DialogBody>
		</Dialog>
	);
}
