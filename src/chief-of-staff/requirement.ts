import type { Reading } from "./board-port";
import type { Exchange } from "./conversation";
import type { ModelProcess } from "./model-process";

type Interpretation = Awaited<ReturnType<ModelProcess["interpret"]>>;
const history = /以前|之前|当时|原来|定过|说过|原话|旧版|决定|交付|做完|进度|进展|现状|这张卡|D-[a-z0-9]{4}/iu;
const recall =
	/^(?:请|帮我|请帮我|我想)?(?:查一下|查查|查找|查询|搜一下|搜索|看一下|看看|列出|找回|回顾|告诉我|核实一下)|^(?:我|我们)?(?:以前|之前|当时|原来).*(?:怎么|哪|什么|吗|是否|过没|[?？])/u;
const change =
	/我改主意|改[成为]|换成|调整[为成]|(?:请|现在|还是|只|先|要|别|再)改|^(?:请)?(?:取消|作废|撤回|撤销)|(?:现在|以后|今后|这次)只/u;
const ambiguity =
	/举例|打比方|比如说|引用|[他她]说|有人说|假设|要不要|先别改|不是让|不要撤|不撤|别取消|不取消|其[他余]不变|剩下的照旧|同上|按刚才|按原来|还是原|除此之外|^(?:就|改成|换成|按|用)?(?:那个|那种|那样|另一个)[。！!]?$/u;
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

export const clarification =
	"还没有确认改口。请在原讨论里用一条消息写清新的完整要求，把问题、引述和改动分开；若不改，请明确说「要求不变」。";

/** 避免把“显示哪里失败”等陈述误作问句。询问历史与要求变更混在一起时先回问。 */
export function classify(text: string, reading: Interpretation, bound: boolean): Interpretation {
	const value = text.trim();
	const question = /[?？]|(?:吗|么|是不是|好不好|行不行)[。！!]?$/u.test(value);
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
