// 额度或用量信息不向任何卡输出。看板的出站扫描器认的是数字、百分比和倒计时这类写法，
// 「额度不多了」这种只说状况、不带数字的话它认不出来；这里补一道，只看本模块自己的输出，不改扫描器。

const QUOTA_SUBJECT_PATTERN =
	/额度|配额|限额|用量|周限|月限|周余|月余|重置券|quota|usage\s+limit|rate\s*limit|weekly\s+limit|session\s+limit|credits?\b|token\s*余量/iu;
const REMAINING_STATUS_PATTERN =
	/剩|(?<!其)余|不多|不够|不足|用完|用光|耗尽|见底|快没|没了|紧张|吃紧|超(?!时)|上限|到顶|重置|恢复|reset|left\b|remain|r[au]n(?:ning)?\s+(?:out|low)|exhaust|hit\b|reached|exceed/iu;
// 「其余」「超时」不是在说多少：「额度信息不给其余的 agent」「rate limit 超时要重试」是正常的规则，不能挡。
const SENTENCE_BOUNDARY_PATTERN = /[。！？!?；;\n]+/u;

/**
 * 这段话有没有谈到额度、用量或限额的剩余状况：同一句里既提到额度这类东西，又说到它的多少或何时恢复。
 * 只提规则不谈状况的（例如「额度信息不给干活的 agent」）不算。宁可多认：认上了只是不输出，原话仍在索引里。
 */
export function talksAboutQuotaRemainingStatus(text: string): boolean {
	return text
		.split(SENTENCE_BOUNDARY_PATTERN)
		.some((sentence) => QUOTA_SUBJECT_PATTERN.test(sentence) && REMAINING_STATUS_PATTERN.test(sentence));
}

/**
 * 一问一答要合起来看：题面问「额度怎么样」、答案是「不多了」，分开看哪一句都不算，合起来就是在说状况。
 * 所以一道选项题的各部分（题面、题头、选项、作答、附言）里，只要有一处提到额度这类东西、有一处说到多少，就算。
 */
export function questionAndAnswerTalkAboutQuotaRemainingStatus(parts: readonly string[]): boolean {
	return (
		parts.some((part) => QUOTA_SUBJECT_PATTERN.test(part)) &&
		parts.some((part) => REMAINING_STATUS_PATTERN.test(part))
	);
}

/** 规则可以登记，具体状况不行：被拒时告诉对方怎么改，不只说不行。 */
export const NEUTRAL_WORDING_HINT =
	"规则本身可以登记：内容改用中性措辞（只写规则，不写额度的多少、剩余或消耗节奏），引文照常引用并加上隐藏（--hide-quotes），它会被核验但不显示。";

export const QUOTA_STATUS_TALK_REJECTION = `这段文字谈到了额度或用量的剩余状况，不能写进会发给卡片的记录。${NEUTRAL_WORDING_HINT}`;

/** 写进决定内容、答复说明这类自由文本前的检查：先过看板的扫描器，再过上面这一道。 */
export function rejectFreeTextCarryingQuotaInformation(
	text: string,
	scanWithKanbanScanner: (text: string) => string | null,
): string | null {
	const scanned = scanWithKanbanScanner(text);
	if (scanned) return `${scanned}。${NEUTRAL_WORDING_HINT}`;
	return talksAboutQuotaRemainingStatus(text) ? QUOTA_STATUS_TALK_REJECTION : null;
}

/** 浏览器输入中的额度比例，含中间换行的提问与选择。 */
export function containsQuotaPercentage(text: string) {
	return QUOTA_SUBJECT_PATTERN.test(text) && /\d\s*[%％]/u.test(text);
}

/** 仅在整组材料已判为含受限状况时使用，保留与该状况无关的独立段落。 */
export function containsQuotaStatusFragment(text: string) {
	return QUOTA_SUBJECT_PATTERN.test(text) || REMAINING_STATUS_PATTERN.test(text) || /\d\s*[%％]/u.test(text);
}
