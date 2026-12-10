import type { IncomingHttpHeaders } from "node:http";

function isHeaderPresent(value: string | string[] | undefined): boolean {
	if (value === undefined) return false;
	if (Array.isArray(value)) return value.length > 0;
	return true;
}

// Node 22+ 原生 fetch（undici）在默认 mode="cors" 下会自动发送严格小写单值 `sec-fetch-mode: cors`，
// 但不附带浏览器的 Origin / Sec-Fetch-Site / Sec-Fetch-Dest / Sec-Fetch-User / Referer。
// 真实浏览器发送 Fetch Metadata 时总是成组附带 Sec-Fetch-Site 与 Sec-Fetch-Dest，且对所有 POST
// （以及跨域请求、沙箱 iframe 的 Origin: null）均附带 Origin。
// 因此仅把「无其它浏览器来源头且严格小写单值 sec-fetch-mode=cors」豁免为非浏览器请求；
// 其余任何 Sec-Fetch-Mode（no-cors / same-origin / navigate / websocket / 非小写变体 / 空值 / 重复值）
// 以及任意 Origin（含 "null"）、Sec-Fetch-Site、Sec-Fetch-Dest、Sec-Fetch-User、Referer 一律判定为浏览器来源。
// 仅按 RFC 9110 §5.6.3 HTTP OWS（SP / HTAB）裁剪外围空白，并严格匹配小写 token `cors`。
const BARE_UNDICI_DEFAULT_CORS_SEC_FETCH_MODE_PATTERN = /^[ \t]*cors[ \t]*$/u;

function isBareUndiciDefaultCorsSecFetchModeHeader(value: string | string[] | undefined): boolean {
	if (typeof value !== "string") return false;
	return BARE_UNDICI_DEFAULT_CORS_SEC_FETCH_MODE_PATTERN.test(value);
}

export function hasBrowserRequestOriginHeaders(headers: Readonly<IncomingHttpHeaders>): boolean {
	if (
		isHeaderPresent(headers.origin) ||
		isHeaderPresent(headers["sec-fetch-site"]) ||
		isHeaderPresent(headers["sec-fetch-dest"]) ||
		isHeaderPresent(headers["sec-fetch-user"]) ||
		isHeaderPresent(headers.referer)
	) {
		return true;
	}
	const secFetchMode = headers["sec-fetch-mode"];
	if (!isHeaderPresent(secFetchMode)) {
		return false;
	}
	return !isBareUndiciDefaultCorsSecFetchModeHeader(secFetchMode);
}
