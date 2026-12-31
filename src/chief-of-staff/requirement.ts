import type { Reading } from "./board-port";
import type { Exchange } from "./conversation";
import type { ModelProcess } from "./model-process";

type Interpretation = Awaited<ReturnType<ModelProcess["interpret"]>>;
const history = /以前|之前|当时|原来|定过|说过|原话|旧版|决定|交付|做完|进度|进展|现状|这张卡|D-[a-z0-9]{4}/iu;
const recall =
	/^(?:请|帮我|请帮我|我想)?(?:查一下|查查|查找|查询|搜一下|搜索|看一下|看看|列出|找回|回顾|告诉我|核实一下)|^(?:我|我们)?(?:以前|之前|当时|原来).*(?:怎么|哪|什么|吗|是否|过没|[?？])/u;
const change =
	/我改主意|改[成为]|换成|调整[为成]|(?:请|现在|还是|只|先|要|别|再)改|^(?:请)?(?:取消|作废|撤回|撤销)|(?:现在|以后|今后|这次)只/u;
const disclaimer =
	/举例|打比方|比如说|引用|[他她]说|有人说|不是让|(?:别|(?<!要)不要|不用|不必|不需要|不是要)(?:改|撤|取消)|不撤|不取消/u;
const ambiguity =
	/假设|要不要|其[他余]不变|剩下的照旧|同上|按刚才|按原来|还是原|除此之外|^(?:就|改成|换成|按|用)?(?:那个|那种|那样|另一个)[。！!]?$/u;
const acknowledgement =
	/^(?:好的?|行|可以|没问题|就这样|对的?|是的?|嗯+|收到|同意|都可[以]?|就按这个|没错|确认|继续|开始吧?|照做|ok|yes)[啊呀吧了。！!.，,～~\s]*$/iu;
const mixed =
	/[，。；;!?？！\n]\s*(?:现在|不过|但是|另外|同时|接下来|请|先|再)?(?:我改|改[为成]|换成|取消|撤[销回]|请转告|转告|重新派|别再|只[看留要检])/u;
export function needsContext(text: string) {
	const value = text.trim();
	return (
		!value ||
		/^(?:如果|要是|等)(?:有空|有时间|方便|看情况)/u.test(value) ||
		acknowledgement.test(value) ||
		/^(?:请|就)?(?:按(?:这个|刚才的|上一个|原来|那个)(?:来|做|办)?|同上|照旧|就这样|和之前一样|改成另一个)[吧。！!.，,～~\s]*$/u.test(
			value,
		)
	);
}

export const clarification = "还没有确认改口。请核对要改动的内容，若不改，可以直接说「要求不变」。";

const asks = /[?？]|(?:吗|么|是不是|好不好|行不行)[。！!]?$/u;
/** 仅给无改动的普通讨论使用。征求意见的口吻也可能是在追问记录或现状。 */
export function asksOpinion(text: string): boolean {
	const value = text.trim();
	if (
		history.test(value) ||
		change.test(value) ||
		recall.test(value) ||
		/上次|曾经|记录|已经|是否已|有没有|哪天|何时|什么时候|多少|在哪|哪里|谁|(?:上线|部署|生效|完成|通过|发布)(?:了|过)?(?:吗|么|没)/u.test(
			value,
		)
	)
		return false;
	return /你觉得|你认为|你建议|你怎么看|有(?:什么|何|哪些)(?:建议|想法|看法)|给(?:我)?(?:点|些|一些)(?:建议|思路)|帮(?:我|忙)想(?:想|一想)|(?:要|应当|应该|需要)注意(?:什么|哪些)|你理解|你明白|聊聊|你在吗/u.test(
		value,
	);
}
/** 判读两次失败后只接住清楚的提问，不能把附带改动的输入当成纯查询放行。 */
export function lookupAfterFailure(text: string) {
	const value = text.trim();
	if (!value || mixed.test(value) || asksOpinion(value)) return false;
	if (
		/[。；;！!？?\n]\s*\S/u.test(value) ||
		/[，,](?!\s*(?:现在|之前|以前|当时|后来|目前|有没有|怎么|是否))/u.test(value)
	)
		return false;
	if (!asks.test(value) && !recall.test(value) && !/(?:了没|呢|如何)$/u.test(value)) return false;
	if (
		/(?:帮我|请你|能否|能不能|可以|麻烦|请|把|给我).*(?:建卡|建张卡|下发|派活|取消|作废|撤回|撤销|调整|修改|缩小|放宽|暂停|停掉|改为|改成|改一下|改下|改掉|换成|部署|执行|提交|推送)/u.test(
			value,
		)
	)
		return false;
	if (/(?:同意|改主意|不要|只要|别再|改用|请做|开始做|转告|继续做|能改|能换|停掉|暂停一下)/u.test(value)) return false;
	return classify(value, { kind: "lookup", terms: [] }, true).kind === "lookup";
}

/** 附问必须逐字来自本条消息的一端，不能把句中的否定、主语或条件偷偷删掉。 */
export function splitQuestion(text: string, reading: Interpretation) {
	const stripThanks = (value: string) =>
		value
			.trim()
			.replace(/(?:[，,]\s*)?(?:多谢|谢谢|辛苦了)[！!。]*$/u, "")
			.trim();
	const question = stripThanks(("question" in reading && reading.question) || "");
	const value = stripThanks(text);
	if (
		!question ||
		(!asks.test(question) &&
			!recall.test(question) &&
			!/^(?:另外|再|也|顺便|还有|帮我|请|接下来)|进度|进展|做到哪|查一下|还有什么|怎么样|结果如何/u.test(question))
	)
		return;
	const boundary = /[，,。；;!?？！\n]/u;
	const head = value.startsWith(question);
	if (!head && !value.endsWith(question)) return;
	const left = head ? question : value.slice(0, -question.length).trim();
	const right = head ? value.slice(question.length).trim() : question;
	if (!boundary.test(left.slice(-1)) && !boundary.test(right[0] ?? "")) return;
	const statement = (head ? right : left).replace(/^[，,。；;!?？！\s]+|[，,；;\s]+$/gu, "");
	if (!statement || asks.test(statement)) return;
	return { statement, question };
}

/** 明确的附问单独查证，决定仍引用真实整条输入。禁止把拆出的片段冒充整条键入。 */
export function classify(text: string, reading: Interpretation, bound: boolean): Interpretation {
	const value = text.trim();
	const question = asks.test(value);
	const hypothetical =
		question &&
		/^(?:请问|想了解|我想知道)?(?:如果|假如|假设|要是|万一|倘若)/u.test(value) &&
		!/[？?。！!]\s*\S/u.test(value);
	// 未跟进卡时，判读模型还没看过目录，不能凭“与当前讨论无关”排除查证。
	if (question && reading.kind === "unrelated" && asksOpinion(value)) return reading;
	if (hypothetical || (!bound && (question || (reading.kind === "lookup" && recall.test(value)))))
		return reading.kind === "lookup" ? reading : { kind: "lookup", terms: [] };
	const parts = bound && splitQuestion(text, reading);
	// 先排除单句假设，再按原文边界核实附问。附问里的历史词不影响改动待确认状态。
	if (parts && reading.kind === "clarify") return reading;
	if (parts && (reading.kind === "revise" || reading.kind === "withdraw")) {
		const { statement } = parts;
		// 连在同一句里的反问可能修饰整条要求。独立附问的假设只影响附问，否定和转述仍查全文。
		const separate = /[。！？!?]$/u.test(value.startsWith(parts.question) ? parts.question : statement);
		if (
			reading.quote !== text ||
			needsContext(statement) ||
			disclaimer.test(value) ||
			/^(?:要不要|能不能|可不可以|是不是|行不行|好不好|可以吗)(?:这样|这么|改|做|办|调整)*[呢吗吧？?。!！\s]*$/u.test(
				parts.question,
			) ||
			ambiguity.test(separate ? statement : value) ||
			/^(?:[“「『"]|如果|假如|要是|能否|可否|是否|假如说|万一|假使)/u.test(statement) ||
			/^(?:请问|怎么|为什么|有没|能不能|先前|原先|以往|以前|之前|当时|过去|记得)/u.test(statement) ||
			(reading.kind === "withdraw" && !/(撤销|撤回|取消|作废|废止)/u.test(statement))
		)
			return { kind: "clarify" };
		return { kind: reading.kind, quote: text };
	}
	const historical = recall.test(value) && history.test(value);
	const changing = change.test(value);
	if (reading.kind === "continue" && !question && !historical && !changing) return reading;
	if (needsContext(value)) return { kind: changing ? "clarify" : "unrelated" };
	if ((question || historical) && mixed.test(value)) return { kind: "clarify" };
	const aboutChange =
		/(改[成为]|换成|调整为)(什么|了什么|哪|谁)|(?:什么时[候间]|何时|哪天|谁|怎么).*(?:改[成为]|换成|撤回)|^(?:查看|查一下|看一下|找出|列出|帮我查).*(?:以前|之前|原话|旧版|历史|记录)/u.test(
			value,
		);
	if (aboutChange && !mixed.test(value)) return reading.kind === "lookup" ? reading : { kind: "lookup", terms: [] };
	if (historical && (!changing || question))
		return reading.kind === "lookup" ? reading : { kind: "lookup", terms: [] };
	if (reading.kind === "lookup") {
		if (changing) return { kind: "clarify" };
		return reading;
	}
	if (reading.kind === "revise" || reading.kind === "withdraw" || reading.kind === "issue") {
		if (
			question ||
			disclaimer.test(value) ||
			ambiguity.test(value) ||
			/^[“「『"]/u.test(value) ||
			!reading.quote.trim() ||
			!text.includes(reading.quote) ||
			(reading.kind === "withdraw" && !/(撤销|撤回|取消|作废|废止)/u.test(value)) ||
			(reading.kind === "issue") === bound ||
			(reading.quote !== text && /[。！；;\n]\s*\S/u.test(value))
		)
			return { kind: "clarify" };
		return { kind: reading.kind, quote: text };
	}
	if (changing && !/不改了|不要改|不需要改|有人说|举例|不是让/u.test(value)) return { kind: "clarify" };
	if (question && history.test(value)) return { kind: "lookup", terms: [] };
	return reading;
}
export function asChange(reading: Interpretation, message: Exchange): Reading {
	if (reading.kind === "unrelated" || reading.kind === "clarify") return { kind: reading.kind };
	if (
		(reading.kind === "revise" || reading.kind === "withdraw") &&
		!message.composed &&
		reading.quote === message.text
	)
		return reading;
	return { kind: "clarify" };
}
