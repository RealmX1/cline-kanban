// 今日进展的「等效 API 价格」：tokens × 内置价目快照，只用于这份统计。
//
// Coding Plan（Claude Code 订阅、ChatGPT 套餐下的 Codex）不按 token 计费，原生转录里也没有美元数。
// 这里给出的是「同样用量按公开 API 标价」的参照值，不是账单，也不是 harness 自报的费用。
// agent 资源 journal（task-agent-conversation-model-token-usage-journal-recorder.ts）仍只记 harness 自报值。
//
// 价目按具体模型 id 记录，不收录 `opus`、`latest` 之类会随上游漂移的别名；未收录的模型照常统计 token，费用标为未定价。
// 价格改动时更新快照与 asOfDate：费用在读取时计算，新价目对已有用量回溯生效。

export const DAILY_WORK_PROGRESS_TOKEN_USAGE_PRICE_SNAPSHOT_AS_OF_DATE = "2026-12-23";

/** 一档价格，单位 USD / 百万 token。 */
interface TokenPriceTier {
	input: number;
	/** Anthropic 的 5 分钟写入；OpenAI 的 30 分钟写入。 */
	shortCacheWrite: number;
	/** Anthropic 的 1 小时写入；OpenAI 的 12 小时写入。 */
	longCacheWrite: number;
	cacheRead: number;
	output: number;
}
interface ModelPrice {
	standard: TokenPriceTier;
	/** 超过分档阈值的 prompt 使用的价格；Anthropic 只有 Haiku 5.5（>100K），OpenAI 为 >272K。 */
	standardLongPrompt?: TokenPriceTier;
	fast?: TokenPriceTier;
	fastLongPrompt?: TokenPriceTier;
	/** OpenAI Ultrafast 档（当前按标准档 3× 促销价估算，2027-03-01 起按官方公告调至 6×，届时需更新）。 */
	ultrafast?: TokenPriceTier;
	ultrafastLongPrompt?: TokenPriceTier;
}
interface ProviderPriceSnapshot {
	providerId: string;
	displayName: string;
	sourceUrl: string;
	/** 超出这个 prompt 长度时套用 LongPrompt 档。 */
	longPromptThreshold: "none" | "over_100k" | "over_272k";
	modelsById: Record<string, ModelPrice>;
}

const tier = (
	input: number,
	shortCacheWrite: number,
	longCacheWrite: number,
	cacheRead: number,
	output: number,
): TokenPriceTier => ({ input, shortCacheWrite, longCacheWrite, cacheRead, output });

const scaleTier = (base: TokenPriceTier, multiplier: number): TokenPriceTier => ({
	input: base.input * multiplier,
	shortCacheWrite: base.shortCacheWrite * multiplier,
	longCacheWrite: base.longCacheWrite * multiplier,
	cacheRead: base.cacheRead * multiplier,
	output: base.output * multiplier,
});

// OpenAI Ultrafast 档截至 2027-02-28（太平洋时间）为标准档 3× 促销价；
// 官方公告 2027-03-01 起调至标准档 6×，届时需同步核对并更新此倍率或改为按日期分段。
const OPENAI_ULTRAFAST_STANDARD_MULTIPLIER = 3;

/**
 * Anthropic 的 fast mode 页面只给出 input/output 价（均为标准价的 2 倍）；缓存类按同一倍率推算。
 * 这是本统计的假设，页面若给出缓存的快速档价格，应改为直接录入。
 */
function anthropicFastTier(standard: TokenPriceTier, input: number, output: number): TokenPriceTier {
	const ratio = input / standard.input;
	return {
		input,
		shortCacheWrite: standard.shortCacheWrite * ratio,
		longCacheWrite: standard.longCacheWrite * ratio,
		cacheRead: standard.cacheRead * ratio,
		output,
	};
}

const opus56 = tier(4, 5, 8, 0.2, 20);
const opus55 = tier(4, 5, 8, 0.2, 20);
const fable52 = tier(8, 10, 16, 0.2, 40);
const fable51 = tier(10, 12.5, 20, 0.25, 50);
const fable5 = tier(10, 12.5, 20, 1, 50);
const opus5Family = tier(5, 6.25, 10, 0.5, 25);
const sonnet4Family = tier(3, 3.75, 6, 0.3, 15);
const opus41Family = tier(15, 18.75, 30, 1.5, 75);

// 数值取自 https://platform.claude.com/docs/en/about-claude/pricing （2026-12-23 补充 claude-opus-5-6 / claude-sonnet-5-6；页面未标注更新日期）。
const ANTHROPIC_PRICES: ProviderPriceSnapshot = {
	providerId: "anthropic",
	displayName: "Anthropic",
	sourceUrl: "https://platform.claude.com/docs/en/about-claude/pricing",
	longPromptThreshold: "over_100k",
	modelsById: {
		"claude-opus-5-6": { standard: opus56, fast: anthropicFastTier(opus56, 8, 40) },
		"claude-sonnet-5-6": { standard: tier(2, 2.5, 4, 0.1, 10) },
		"claude-opus-5-5": { standard: opus55, fast: anthropicFastTier(opus55, 8, 40) },
		"claude-sonnet-5-5": { standard: tier(2, 2.5, 4, 0.1, 10) },
		"claude-haiku-5-5": {
			standard: tier(0.1, 0.125, 0.2, 0.01, 0.5),
			standardLongPrompt: tier(0.5, 0.625, 1, 0.05, 2.5),
		},
		"claude-fable-5-2": { standard: fable52, fast: anthropicFastTier(fable52, 16, 80) },
		"claude-mythos-5-2": { standard: fable52, fast: anthropicFastTier(fable52, 16, 80) },
		"claude-fable-5-1": { standard: fable51 },
		"claude-mythos-5-1": { standard: fable51 },
		"claude-fable-5": { standard: fable5 },
		"claude-mythos-5": { standard: fable5 },
		"claude-opus-5": { standard: opus5Family, fast: anthropicFastTier(opus5Family, 10, 50) },
		"claude-opus-4-8": { standard: opus5Family, fast: anthropicFastTier(opus5Family, 10, 50) },
		"claude-opus-4-7": { standard: opus5Family },
		"claude-opus-4-6": { standard: opus5Family },
		"claude-opus-4-5": { standard: opus5Family },
		"claude-sonnet-5": { standard: tier(2, 2.5, 4, 0.2, 10) },
		"claude-sonnet-4-6": { standard: sonnet4Family },
		"claude-sonnet-4-5": { standard: sonnet4Family },
		"claude-sonnet-4": { standard: sonnet4Family },
		"claude-haiku-4-5": { standard: tier(1, 1.25, 2, 0.1, 5) },
		"claude-opus-4-1": { standard: opus41Family },
		"claude-opus-4": { standard: opus41Family },
	},
};

const gpt62AstraStandard = tier(8, 10, 20, 0.4, 40);
const gpt62AstraStandardLong = tier(16, 20, 40, 0.8, 60);
const gpt62SolStandard = tier(2, 2.5, 5, 0.1, 10);
const gpt62SolStandardLong = tier(4, 5, 10, 0.2, 15);

// 数值取自 https://developers.openai.com/api/docs/pricing 的 Standard、Fast 与 Ultrafast 档（2026-12-16 核对 gpt-6.3-astra 与 Ultrafast；页面未标注更新日期）。
// 列依次为 Input / 30m write / 12h write / Cached input / Output。
// 注意：gpt-6.2-astra / gpt-6.2-sol 的 Ultrafast 档目前按 3× 标准档收录（促销期至 2027-02-28，2027-03-01 起官方将调整为 6×，待届时更新）；gpt-6.3-astra 官方不提供 Ultrafast 档。
const OPENAI_PRICES: ProviderPriceSnapshot = {
	providerId: "openai",
	displayName: "OpenAI",
	sourceUrl: "https://developers.openai.com/api/docs/pricing",
	longPromptThreshold: "over_272k",
	modelsById: {
		"gpt-6.3-astra": {
			standard: tier(8, 10, 20, 0.4, 40),
			standardLongPrompt: tier(16, 20, 40, 0.8, 60),
			fast: tier(16, 20, 40, 0.8, 80),
			fastLongPrompt: tier(32, 40, 80, 1.6, 120),
		},
		"gpt-6.2-astra": {
			standard: gpt62AstraStandard,
			standardLongPrompt: gpt62AstraStandardLong,
			fast: tier(16, 20, 40, 0.8, 80),
			fastLongPrompt: tier(32, 40, 80, 1.6, 120),
			ultrafast: scaleTier(gpt62AstraStandard, OPENAI_ULTRAFAST_STANDARD_MULTIPLIER),
			ultrafastLongPrompt: scaleTier(gpt62AstraStandardLong, OPENAI_ULTRAFAST_STANDARD_MULTIPLIER),
		},
		"gpt-6.2-sol": {
			standard: gpt62SolStandard,
			standardLongPrompt: gpt62SolStandardLong,
			fast: tier(4, 5, 10, 0.2, 20),
			fastLongPrompt: tier(8, 10, 20, 0.4, 30),
			ultrafast: scaleTier(gpt62SolStandard, OPENAI_ULTRAFAST_STANDARD_MULTIPLIER),
			ultrafastLongPrompt: scaleTier(gpt62SolStandardLong, OPENAI_ULTRAFAST_STANDARD_MULTIPLIER),
		},
		"gpt-6-astra": {
			standard: tier(10, 12.5, 25, 1, 50),
			standardLongPrompt: tier(20, 25, 50, 2, 75),
			fast: tier(20, 25, 50, 2, 100),
			fastLongPrompt: tier(40, 50, 100, 4, 150),
		},
		"gpt-6.1-sol": {
			standard: tier(2, 2.5, 5, 0.1, 10),
			standardLongPrompt: tier(4, 5, 10, 0.2, 15),
			fast: tier(4, 5, 10, 0.2, 20),
			fastLongPrompt: tier(8, 10, 20, 0.4, 30),
		},
		"gpt-6.1-terra": {
			standard: tier(1, 1.25, 2.5, 0.05, 5),
			standardLongPrompt: tier(2, 2.5, 5, 0.1, 7.5),
			fast: tier(2, 2.5, 5, 0.1, 10),
			fastLongPrompt: tier(4, 5, 10, 0.2, 15),
		},
		"gpt-6-sol": {
			standard: tier(2, 2.5, 5, 0.2, 10),
			standardLongPrompt: tier(4, 5, 10, 0.4, 15),
			fast: tier(4, 5, 10, 0.4, 20),
			fastLongPrompt: tier(8, 10, 20, 0.8, 30),
		},
		"gpt-6-luna": {
			standard: tier(0.1, 0.125, 0.25, 0.01, 0.5),
			standardLongPrompt: tier(0.2, 0.25, 0.5, 0.02, 0.75),
			fast: tier(0.2, 0.25, 0.5, 0.02, 1),
			fastLongPrompt: tier(0.4, 0.5, 1, 0.04, 1.5),
		},
		// 页面未列出缓存写入价，按普通输入价估算。
		"gpt-5.3-codex": { standard: tier(1.75, 1.75, 1.75, 0.175, 14), fast: tier(3.5, 3.5, 3.5, 0.35, 28) },
	},
};

// 数值取自 https://ai.google.dev/gemini-api/docs/pricing （2026-12-10 读取；Gemini 4 全 1M 上下文统一定价、隐式缓存）。
// 页面未单独收取缓存写入附加费，short/long cache write 按普通输入价计。
const GOOGLE_PRICES: ProviderPriceSnapshot = {
	providerId: "google",
	displayName: "Google",
	sourceUrl: "https://ai.google.dev/gemini-api/docs/pricing",
	longPromptThreshold: "none",
	modelsById: {
		"gemini-4-hydrogen": { standard: tier(1.5, 1.5, 1.5, 0.075, 7.5) },
		"gemini-4-neon": { standard: tier(3, 3, 3, 0.15, 15) },
		"gemini-4-carbon": { standard: tier(4, 4, 4, 0.2, 20) },
		"gemini-4-argon": { standard: tier(4, 4, 4, 0.2, 20) },
	},
};

// 数值取自 https://platform.kimi.com/docs/pricing/chat （2026-12-10 读取；全上下文统一定价）。
// 列依次为 Input / 5m write / 1h write / Cache read / Output；高速档（-highspeed）为官方 2x 标价，cache read 仍为 $0.20。
// 浮动别名 kimi-for-coding / kimi-for-coding-highspeed 刻意不收录，照常计 token 并标为未定价。
const MOONSHOT_PRICES: ProviderPriceSnapshot = {
	providerId: "moonshot",
	displayName: "Moonshot",
	sourceUrl: "https://platform.kimi.com/docs/pricing/chat",
	longPromptThreshold: "none",
	modelsById: {
		"kimi-k3.1-pro": {
			standard: tier(2, 2, 4, 0.2, 10),
			fast: tier(4, 4, 8, 0.2, 20),
		},
		"kimi-k3": { standard: tier(3, 3, 6, 0.3, 15) },
	},
};

const ANTIGRAVITY_EFFORT_SUFFIX_PATTERN = /-(?:tiered-)?(?:minimal|low|medium|high|xhigh|max)$/u;
const MOONSHOT_MODEL_ID_ALIASES: Record<string, string> = {
	"k3.1-pro": "kimi-k3.1-pro",
	k3: "kimi-k3",
	"k3-256k": "kimi-k3",
};

const PRICE_SNAPSHOTS: ReadonlyMap<string, ProviderPriceSnapshot> = new Map(
	[ANTHROPIC_PRICES, OPENAI_PRICES, GOOGLE_PRICES, MOONSHOT_PRICES].map((snapshot) => [snapshot.providerId, snapshot]),
);

export function readDailyWorkProgressTokenUsagePriceSources(): Array<{
	providerId: string;
	displayName: string;
	sourceUrl: string;
}> {
	return [...PRICE_SNAPSHOTS.values()].map(({ providerId, displayName, sourceUrl }) => ({
		providerId,
		displayName,
		sourceUrl,
	}));
}

export function readDailyWorkProgressTokenUsageProviderDisplayName(providerId: string): string {
	if (providerId === "antigravity") return GOOGLE_PRICES.displayName;
	if (providerId === "kimi-code") return MOONSHOT_PRICES.displayName;
	if (providerId === "kimi-custom") return "Kimi 自定义";
	if (providerId.startsWith("kimi-custom:")) return providerId.slice("kimi-custom:".length);
	if (providerId === "omp") return "oh-my-pi";
	if (providerId.startsWith("omp:")) {
		const innerProviderId = providerId.slice(4);
		return PRICE_SNAPSHOTS.get(innerProviderId)?.displayName ?? innerProviderId;
	}
	return PRICE_SNAPSHOTS.get(providerId)?.displayName ?? providerId;
}

export interface DailyWorkProgressTokenUsagePricedQuantity {
	providerId: string;
	modelId: string;
	speed: string;
	inferenceGeo: string;
	promptSizeClass: "up_to_100k" | "up_to_272k" | "over_272k";
	uncachedInputTokens: number;
	cacheWrite5mInputTokens: number;
	cacheWrite1hInputTokens: number;
	cacheWriteUnspecifiedInputTokens: number;
	cacheReadInputTokens: number;
	outputTokens: number;
}

/** 返回等效 API 费用（USD）；价目里没有这个模型或这一档时返回 null。 */
export function estimateDailyWorkProgressTokenUsageCostUsd(
	quantity: DailyWorkProgressTokenUsagePricedQuantity,
): number | null {
	let effectiveProviderId = quantity.providerId;
	let modelId = quantity.modelId;
	let speedTier: "standard" | "fast" | "ultrafast" | null =
		quantity.speed === "standard" || quantity.speed === "fast" || quantity.speed === "ultrafast"
			? quantity.speed
			: null;
	// 价目只收录标准档、快速档与已声明的 ultrafast 档；flex 等其他显式档位直接标为未定价，不被模型后缀覆写。
	if (speedTier === null) return null;
	if (effectiveProviderId === "antigravity") {
		modelId = modelId.replace(ANTIGRAVITY_EFFORT_SUFFIX_PATTERN, "");
		if (modelId.startsWith("gemini-")) effectiveProviderId = "google";
		else if (modelId.startsWith("claude-")) effectiveProviderId = "anthropic";
		else return null;
	} else if (effectiveProviderId === "kimi-code") {
		effectiveProviderId = "moonshot";
	} else if (effectiveProviderId.startsWith("omp:")) {
		effectiveProviderId = effectiveProviderId.slice(4);
	}
	const snapshot = PRICE_SNAPSHOTS.get(effectiveProviderId);
	if (!snapshot) return null;
	if (modelId.endsWith("-ultrafast")) {
		if (speedTier !== "standard" && speedTier !== "ultrafast") return null;
		modelId = modelId.slice(0, -"-ultrafast".length);
		speedTier = "ultrafast";
	} else if (modelId.endsWith("-fast")) {
		if (speedTier !== "standard" && speedTier !== "fast") return null;
		modelId = modelId.slice(0, -5);
		speedTier = "fast";
	} else if (effectiveProviderId === "moonshot" && modelId.endsWith("-highspeed")) {
		const baseModel = modelId.slice(0, -"-highspeed".length);
		if (baseModel && !baseModel.startsWith("kimi-for-coding")) {
			if (speedTier !== "standard" && speedTier !== "fast") return null;
			modelId = baseModel;
			speedTier = "fast";
		}
	}
	if (effectiveProviderId === "moonshot") modelId = MOONSHOT_MODEL_ID_ALIASES[modelId] ?? modelId;
	// 带日期后缀的快照 id（如 claude-haiku-4-5-20251001）与同一型号同价。
	const price = snapshot.modelsById[modelId] ?? snapshot.modelsById[modelId.replace(/-\d{8}$/u, "")];
	if (!price) return null;
	const longPrompt =
		snapshot.longPromptThreshold === "over_100k"
			? quantity.promptSizeClass !== "up_to_100k"
			: snapshot.longPromptThreshold === "over_272k"
				? quantity.promptSizeClass === "over_272k"
				: false;
	// 有长 prompt 分档的型号，加速档也必须有对应分档，否则宁可标为未定价。
	const selected =
		speedTier === "ultrafast"
			? longPrompt && price.standardLongPrompt
				? price.ultrafastLongPrompt
				: price.ultrafast
			: speedTier === "fast"
				? longPrompt && price.standardLongPrompt
					? price.fastLongPrompt
					: price.fast
				: longPrompt
					? (price.standardLongPrompt ?? price.standard)
					: price.standard;
	if (!selected) return null;
	// Claude 4.6 及以后型号指定 US-only inference（inference_geo 非 global）时，全部 token 类别 1.1 倍。
	const residencyMultiplier =
		snapshot.providerId === "anthropic" && quantity.inferenceGeo !== "" && quantity.inferenceGeo !== "global"
			? 1.1
			: 1;
	const dollars =
		quantity.uncachedInputTokens * selected.input +
		// 缺少写入时长细分的缓存写入按较短（较便宜）的一档估算。
		(quantity.cacheWrite5mInputTokens + quantity.cacheWriteUnspecifiedInputTokens) * selected.shortCacheWrite +
		quantity.cacheWrite1hInputTokens * selected.longCacheWrite +
		quantity.cacheReadInputTokens * selected.cacheRead +
		quantity.outputTokens * selected.output;
	return (dollars / 1_000_000) * residencyMultiplier;
}
