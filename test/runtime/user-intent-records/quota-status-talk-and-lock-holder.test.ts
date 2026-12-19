import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { loadDecisionLedger, proposeDecision } from "../../../src/user-intent-records/decision-ledger";
import {
	rejectFreeTextCarryingQuotaInformation,
	talksAboutQuotaRemainingStatus,
} from "../../../src/user-intent-records/quota-status-talk";
import {
	createRecordsStorage,
	isLockHolderProcessReplaced,
	withRecordsFileLock,
} from "../../../src/user-intent-records/records-storage";
import {
	countUtterancesWithheldFromOutput,
	searchUtterances,
	sha256Hex,
	type UtteranceRecord,
	verifyQuoteAgainstUtterance,
} from "../../../src/user-intent-records/utterance-index";

let directory = "";
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "user-intent-quota-lock-"));
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

function utterance(suffix: string, text: string, overrides: Partial<UtteranceRecord> = {}): UtteranceRecord {
	const messageId = `aaaaaaaa-aaaa-4aaa-8aaa-${suffix.padStart(12, "0")}`;
	return {
		v: 1,
		recordType: "utterance",
		utteranceId: `claude:session-1#${messageId}`,
		device: "device-a",
		agent: "claude",
		nativeSessionId: "session-1",
		messageId,
		dedupKey: `claude#id#${messageId}`,
		utteredAt: "2026-11-20T10:00:00.000Z",
		kind: "typed",
		channel: "terminal",
		text,
		textSha256: sha256Hex(text),
		spans: [],
		question: null,
		kanbanTask: null,
		transcript: { path: "/fixture/transcript.jsonl", startLine: 1 },
		redactionPolicyVersion: "test",
		classifierVersion: 2,
		collectedAt: "2026-11-20T10:00:01.000Z",
		...overrides,
	};
}

it("谈到额度剩余状况的话认得出；只提规则、不谈状况的不算", () => {
	for (const text of [
		"额度不多了，今天先停。",
		"等额度重置之后再跑全量。",
		"这周用量快到上限了",
		"先做别的。\n配额用完了再说。",
		"we are running low on quota",
		"The weekly limit resets tomorrow.",
	])
		expect(talksAboutQuotaRemainingStatus(text), text).toBe(true);
	for (const text of [
		"额度信息不给干活的 agent。",
		"额度或用量信息不进任何条目。",
		"其余的照原计划做；另外写一条关于额度的规则。",
		// 「其余」「超时」不是在说多少，这些是正常的规则。
		"额度信息不给其余的 agent。",
		"接口的 rate limit 超时要重试三次。",
		"导出改成分页。",
	])
		expect(talksAboutQuotaRemainingStatus(text), text).toBe(false);
});

it("谈额度状况的原话留在索引里，查不出来、只计数；当引文时照常逐字核验", () => {
	const plain = utterance("1", "导出改成分页。");
	const quotaTalk = utterance("2", "额度不多了，导出先别动。");
	const index = [plain, quotaTalk];
	expect(searchUtterances(index, { keywords: ["导出"] }).map((found) => found.utteranceId)).toEqual([
		plain.utteranceId,
	]);
	expect(countUtterancesWithheldFromOutput(index)).toBe(1);
	expect(verifyQuoteAgainstUtterance(quotaTalk, "导出先别动")).toMatchObject({ verified: true });
	expect(verifyQuoteAgainstUtterance(quotaTalk, "导出先别懂")).toMatchObject({
		verified: false,
		failure: "quote_text_not_found_in_utterance",
	});
	// 题面谈到额度状况的选项作答同样不输出。
	const answer = utterance("3", "先停", {
		kind: "option_answer",
		channel: "structured_question",
		question: {
			text: "额度快用完了，先停还是继续？",
			header: null,
			options: ["先停", "继续"],
			selected: ["先停"],
			note: null,
		},
	});
	expect(countUtterancesWithheldFromOutput([answer])).toBe(1);
});

it("写进记录的自由文本：看板扫描器认不出的定性说法由这一道拦下", () => {
	const scanner = (text: string) => (text.includes("87%") ? "扫描器命中" : null);
	// 被拒时不只说不行：告诉对方规则可以登记，改用中性措辞并隐藏引文。
	for (const rejected of [
		rejectFreeTextCarryingQuotaInformation("用量 87%", scanner),
		rejectFreeTextCarryingQuotaInformation("额度见底了，改天再做。", scanner),
	]) {
		expect(rejected).toContain("中性措辞");
		expect(rejected).toContain("--hide-quotes");
	}
	expect(rejectFreeTextCarryingQuotaInformation("用量 87%", scanner)).toContain("扫描器命中");
	expect(rejectFreeTextCarryingQuotaInformation("额度见底了，改天再做。", scanner)).toContain("额度或用量");
	expect(rejectFreeTextCarryingQuotaInformation("导出改成了分页。", scanner)).toBeNull();
});

it("消息里混有程序投递的片段时，整条原话指去掉这些片段后用户写的全部内容", () => {
	const typed = "按下面这条办。";
	const program = "【程序转来的说明：分页大小取五十。】";
	const mixed = utterance("4", `${typed}${program}`, {
		spans: [{ start: typed.length, end: typed.length + program.length, kind: "program_delivered" }],
	});
	expect(verifyQuoteAgainstUtterance(mixed, typed)).toMatchObject({ verified: true, isWholeUtterance: true });
	expect(verifyQuoteAgainstUtterance(mixed, "按下面这条办")).toMatchObject({
		verified: true,
		isWholeUtterance: false,
	});
	// 程序片段夹在中间时，用户写的两段不连着，哪一段都不是「整条」。
	const tail = "做完告诉我。";
	const split = utterance("5", `${typed}${program}${tail}`, {
		spans: [{ start: typed.length, end: typed.length + program.length, kind: "program_delivered" }],
	});
	expect(verifyQuoteAgainstUtterance(split, typed)).toMatchObject({ verified: true, isWholeUtterance: false });
	expect(verifyQuoteAgainstUtterance(split, tail)).toMatchObject({ verified: true, isWholeUtterance: false });
});

it("锁的持有者：进程号还在但启动时间对不上，就是换了进程；查不到时按还是它处理", async () => {
	const holder = { pid: 4242, processStartedAt: 1_700_000_000_000 };
	expect(await isLockHolderProcessReplaced(holder, async () => 1_700_000_001_500)).toBe(false);
	expect(await isLockHolderProcessReplaced(holder, async () => 1_700_000_900_000)).toBe(true);
	expect(await isLockHolderProcessReplaced(holder, async () => null)).toBe(false);
	// 旧格式的锁文件没记启动时间：不下结论。
	expect(await isLockHolderProcessReplaced({ pid: 4242, processStartedAt: null }, async () => 1)).toBe(false);
	// 对着真实进程：本进程自己记的启动时间与系统查到的对得上。
	expect(
		await isLockHolderProcessReplaced({ pid: process.pid, processStartedAt: Math.round(performance.timeOrigin) }),
	).toBe(false);
});

it("留下的锁文件写着一个还活着、但早已换了进程的进程号：立刻接管，不用等到过期", async () => {
	const target = join(directory, "records.jsonl");
	// 本进程的进程号是活的，但记下的启动时间是很久以前的另一个进程。
	await writeFile(
		`${target}.lock`,
		JSON.stringify({
			pid: process.pid,
			processStartedAt: Date.parse("2020-01-01T00:00:00Z"),
			acquiredAt: Date.now(),
		}),
	);
	const startedAt = Date.now();
	let lockContent = "";
	await withRecordsFileLock(target, async () => {
		lockContent = await readFile(`${target}.lock`, "utf8");
	});
	expect(Date.now() - startedAt).toBeLessThan(10_000);
	expect(JSON.parse(lockContent)).toMatchObject({
		pid: process.pid,
		processStartedAt: Math.round(performance.timeOrigin),
	});
});

it("规则可以登记、状况不显示：内容用中性措辞，引文照常核验但只显示「引文未显示」", async () => {
	const storage = createRecordsStorage(join(directory, "records"));
	const scanner = () => null;
	const rejectFreeText = (text: string) => rejectFreeTextCarryingQuotaInformation(text, scanner);
	const recordedBy = { workspaceId: null, taskId: null, conversationSessionId: null };
	// 这句既有规则也带着状况：整条不输出。
	const ruleWithStatus = utterance("6", "额度快见底了；以后额度的事一律不要写给干活的 agent。");
	const plainRule = utterance("7", "给干活的 agent 的说明里只写要做什么。");
	const index = [ruleWithStatus, plainRule];

	// 把原话照抄进内容：被拒，并提示怎么改。
	await expect(
		proposeDecision(storage, index, {
			content: ruleWithStatus.text,
			strength: "stated_on_its_own",
			quotes: [
				{ source: "utterance_index", utteranceId: ruleWithStatus.utteranceId, quoteText: ruleWithStatus.text },
			],
			recordedBy,
			rejectFreeText,
		}),
	).rejects.toThrow(/中性措辞/u);

	// 内容改成了中性措辞，但引文没隐藏：引文会显示，照样被拒，提示加上隐藏。
	await expect(
		proposeDecision(storage, index, {
			content: "资源状况一类的信息不写给干活的 agent。",
			strength: "stated_on_its_own",
			quotes: [
				{ source: "utterance_index", utteranceId: ruleWithStatus.utteranceId, quoteText: ruleWithStatus.text },
			],
			recordedBy,
			rejectFreeText,
		}),
	).rejects.toThrow(/--hide-quotes/u);
	// 只截了后半句（这半句本身不谈状况）、又没要求隐藏：这段引文显示时会被隐藏，登记时就拒绝并提示。
	await expect(
		proposeDecision(storage, index, {
			content: "资源状况一类的信息不写给干活的 agent。",
			strength: "stated_on_its_own",
			quotes: [
				{
					source: "utterance_index",
					utteranceId: ruleWithStatus.utteranceId,
					quoteText: "以后额度的事一律不要写给干活的 agent。",
				},
			],
			recordedBy,
			rejectFreeText,
		}),
	).rejects.toThrow(/--hide-quotes/u);
	const fromWithheld = await proposeDecision(storage, index, {
		content: "资源状况一类的信息不写给干活的 agent。",
		strength: "stated_on_its_own",
		quotes: [
			{
				source: "utterance_index",
				utteranceId: ruleWithStatus.utteranceId,
				quoteText: ruleWithStatus.text,
				hidden: true,
			},
		],
		recordedBy,
		rejectFreeText,
	});
	// 改一个字的引文照样被拒，而且报错里不带出引文的文字。
	const altered = proposeDecision(storage, index, {
		content: "资源状况一类的信息不写给干活的 agent。",
		strength: "stated_on_its_own",
		quotes: [
			{
				source: "utterance_index",
				utteranceId: ruleWithStatus.utteranceId,
				quoteText: ruleWithStatus.text.replace("见底", "见顶"),
				hidden: true,
			},
		],
		recordedBy,
		rejectFreeText,
	});
	await expect(altered).rejects.toThrow(/引文核验不通过/u);
	await expect(altered).rejects.not.toThrow(/见顶/u);
	// 原话本身没问题，登记的人要求隐藏：同样只显示占位。
	const explicitlyHidden = await proposeDecision(storage, index, {
		content: "说明里只写任务本身。",
		strength: "stated_on_its_own",
		quotes: [
			{ source: "utterance_index", utteranceId: plainRule.utteranceId, quoteText: plainRule.text, hidden: true },
			{
				source: "external_unverified",
				sourceLabel: "别的设备的导出",
				quoteText: "外面抄来的一句",
				unverifiedReason: "不在本机索引里",
				hidden: true,
			},
		],
		recordedBy,
		rejectFreeText,
		allowExternalQuotes: true,
	});

	const ledger = await loadDecisionLedger(storage, index);
	const quotesOf = (decisionId: string) =>
		ledger.decisions.find((decision) => decision.decisionId === decisionId)?.versions[0]?.quotes ?? [];
	expect(quotesOf(fromWithheld.decisionId)).toMatchObject([{ verified: true, hidden: true, quoteText: "" }]);
	expect(quotesOf(explicitlyHidden.decisionId)).toMatchObject([
		{ verified: true, hidden: true, quoteText: "" },
		{ verified: false, hidden: true, quoteText: "" },
	]);
	const shown = JSON.stringify(ledger);
	expect(shown).toContain("引文未显示");
	for (const leaked of ["见底", "只写要做什么", "外面抄来的一句"]) expect(shown).not.toContain(leaked);
	// 台账文件是给人和卡片看的那一份，同样不带这些文字；原文只留在变更记录里供核验。
	const ledgerFile = await readFile(join(directory, "records", "decision-ledger.json"), "utf8");
	expect(ledgerFile).not.toContain("见底");
});
