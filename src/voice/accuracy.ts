// 中英混说按汉字、英文单词和数字串计量。编号另外按出现顺序比对，以免长句掩盖短号错误。
function units(text: string) {
	return text.match(/\p{Script=Han}|[a-z]+|\d+/gu) ?? [];
}

function extract(text: string, known: readonly string[] = []) {
	const cards: string[] = [];
	const decisions: string[] = [];
	const plain = text.replace(
		/(?<![a-z0-9])(?:d-[a-z0-9]{4}(?:@\d+)?|[a-z0-9]{5})(?![a-z0-9])/gu,
		(id: string, at: number) => {
			if (id.startsWith("d-")) decisions.push(id);
			else {
				// 带明确前缀的卡号允许五位纯数字或纯字母。无前缀时不把 100ms、arm64、added 等词当作编号。
				const marked = /(?:卡号|任务号|#)\s*[：:]?\s*$/u.test(text.slice(Math.max(0, at - 12), at));
				const mixed = /[a-z]/u.test(id) && /\d/u.test(id);
				const likely =
					mixed &&
					(/^[a-f0-9]+$/u.test(id) || /[a-z]\d+[a-z]|\d[a-z]+\d/u.test(id) || /^[a-z]{1,2}\d+$/u.test(id));
				if (!marked && !known.includes(id) && !likely) return id;
				cards.push(id);
			}
			return " ";
		},
	);
	return { plain, cards, decisions };
}

function distance(reference: string[], actual: string[]) {
	const row = Array.from({ length: actual.length + 1 }, (_, i) => i);
	for (const [i, token] of reference.entries()) {
		let previous = i;
		row[0] = i + 1;
		for (let j = 0; j < actual.length; j++) {
			const above = row[j + 1] ?? 0;
			row[j + 1] = Math.min(above + 1, (row[j] ?? 0) + 1, previous + Number(token !== actual[j]));
			previous = above;
		}
	}
	return row.at(-1) ?? 0;
}

export function score(reference: string, actual: string) {
	const normalized = reference.normalize("NFKC").toLowerCase();
	const output = actual.normalize("NFKC").toLowerCase();
	const expected = extract(normalized);
	// 同一串字符在参考文本中还作普通词或数量时，不据此推断无前缀的编号。
	const unambiguous = expected.cards.filter((id) => !expected.plain.includes(id));
	const recognized = extract(output, unambiguous);
	const mixed = /\p{Script=Han}/u.test(expected.plain) && /[a-z]/u.test(expected.plain);
	const words = mixed ? units(normalized) : [];
	const cardErrors = distance(expected.cards, recognized.cards);
	const decisionErrors = distance(expected.decisions, recognized.decisions);
	return {
		mixedUnits: words.length,
		mixedErrors: mixed ? distance(words, units(output)) : 0,
		cardCount: expected.cards.length,
		cardErrors,
		decisionCount: expected.decisions.length,
		decisionErrors,
		idCount: expected.cards.length + expected.decisions.length,
		idErrors: cardErrors + decisionErrors,
	};
}
