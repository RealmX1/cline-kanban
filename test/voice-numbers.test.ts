import { expect, it } from "vitest";
import { corrections } from "../src/voice/vocabulary";

it("识别到真实卡号也显示卡名，字母 d 的歧义留给本人", () => {
	const ids = ["d7890", "D-7890", "D-test", "49fe4"];
	expect(
		corrections("卡号 D-7890，D-7890，按 D test，four nine f e four，49fe4", ids, new Map([["49fe4", "示例卡"]])),
	).toMatchObject([
		{ choices: ["d7890"], exact: true },
		{ choices: ["d7890", "D-7890"], exact: false },
		{ choices: ["D-test"], exact: true },
		{ choices: ["49fe4"], exact: true },
		{ choices: ["49fe4"], labels: { "49fe4": "示例卡" }, exact: true },
	]);
});
it("英文术语不截走后面的编号，编号里的数字词保持字面值", () => {
	const ids = ["49fe4", "ab123", "D-one2", "D-four", "D-abcd", "done1", "cafe1"];
	expect(
		corrections("PR four nine f e four，API a b 1 2 3，D-one2、D-four、决定 abcd一直有效，done1，cafe one", ids).map(
			(c) => c.choices,
		),
	).toEqual([["49fe4"], ["ab123"], ["D-one2"], ["D-four"], ["D-abcd"], ["done1"]]);
});
