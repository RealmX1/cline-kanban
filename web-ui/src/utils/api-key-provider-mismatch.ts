// API Key 前缀与 Base URL 域名的软校验：只给提示、不阻止保存（中转网关、私有代理常用他家前缀的 key）。
// 只返回识别出的已知前缀与服务商名，绝不回显 key 本身。

interface KnownApiKeyPrefix {
	prefix: string;
	providerName: string;
	hostMatches: (hostname: string) => boolean;
}

const endsWithDomain = (hostname: string, domain: string) => hostname === domain || hostname.endsWith(`.${domain}`);

// 更长的前缀在前：sk-proj- / sk-ant- / sk-or- 都以 sk- 开头。
const KNOWN_API_KEY_PREFIXES: readonly KnownApiKeyPrefix[] = [
	{ prefix: "sk-proj-", providerName: "OpenAI", hostMatches: (host) => endsWithDomain(host, "openai.com") },
	{ prefix: "sk-ant-", providerName: "Anthropic", hostMatches: (host) => endsWithDomain(host, "anthropic.com") },
	{ prefix: "sk-or-", providerName: "OpenRouter", hostMatches: (host) => endsWithDomain(host, "openrouter.ai") },
	{ prefix: "AIza", providerName: "Google", hostMatches: (host) => endsWithDomain(host, "googleapis.com") },
];

export interface ApiKeyProviderMismatch {
	keyPrefix: string;
	expectedProviderName: string;
	baseUrlHostname: string;
	message: string;
}

export function detectApiKeyProviderMismatch(
	keyPrefix: string,
	baseUrl: string | undefined,
): ApiKeyProviderMismatch | null {
	const trimmedPrefix = keyPrefix.trim();
	if (!trimmedPrefix || !baseUrl) return null;
	let hostname: string;
	try {
		hostname = new URL(baseUrl).hostname.toLowerCase();
	} catch {
		return null;
	}
	const known = KNOWN_API_KEY_PREFIXES.find((entry) => trimmedPrefix.startsWith(entry.prefix));
	if (!known || known.hostMatches(hostname)) return null;
	return {
		keyPrefix: known.prefix,
		expectedProviderName: known.providerName,
		baseUrlHostname: hostname,
		message: `Key 前缀 ${known.prefix} 通常属于 ${known.providerName}，但 Base URL 指向 ${hostname}；如使用中转网关可忽略此提示。`,
	};
}

/** 浏览器侧对用户刚输入的新 key 做与后端一致的脱敏：只露最后 4 位，长度不足 8 时一位都不露。 */
export function maskApiKeyTail(apiKey: string): string {
	const trimmed = apiKey.trim();
	return trimmed.length < 8 ? "••••" : `…${trimmed.slice(-4)}`;
}
