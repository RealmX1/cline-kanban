// @vitest-environment node
import { describe, expect, it } from "vitest";

import {
	findAntigravityPostPositionedSlashCommands,
	listUniqueAntigravitySlashCommandTokens,
	prependAntigravitySlashCommandsToPrompt,
} from "@/utils/antigravity-inline-slash-skill-hint";

describe("antigravity-inline-slash-skill-hint", () => {
	it("detects post-positioned kebab-case skills and known single-segment Antigravity commands", () => {
		expect(findAntigravityPostPositionedSlashCommands("commit and /base-branch-sync")).toEqual([
			{ token: "/base-branch-sync", startIndex: 11 },
		]);

		expect(
			findAntigravityPostPositionedSlashCommands("都提交都同步主干/base-branch-sync; cc部署暂不立刻进行"),
		).toEqual([{ token: "/base-branch-sync", startIndex: 8 }]);

		expect(findAntigravityPostPositionedSlashCommands("commit and /base-branch-sync.")).toEqual([
			{ token: "/base-branch-sync", startIndex: 11 },
		]);

		expect(findAntigravityPostPositionedSlashCommands("先做方案然后进 /plan，最后 /base-branch-sync")).toEqual([
			{ token: "/plan", startIndex: 8 },
			{ token: "/base-branch-sync", startIndex: 17 },
		]);

		const dunhaoPrompt = "依次执行 /base-branch-sync、/cline-kanban-local-deploy";
		expect(findAntigravityPostPositionedSlashCommands(dunhaoPrompt)).toEqual([
			{ token: "/base-branch-sync", startIndex: dunhaoPrompt.indexOf("/base-branch-sync") },
			{ token: "/cline-kanban-local-deploy", startIndex: dunhaoPrompt.indexOf("/cline-kanban-local-deploy") },
		]);

		const urlFollowedByChinesePunctuation = "查看 https://example.com，然后执行/base-branch-sync";
		expect(findAntigravityPostPositionedSlashCommands(urlFollowedByChinesePunctuation)).toEqual([
			{ token: "/base-branch-sync", startIndex: urlFollowedByChinesePunctuation.indexOf("/base-branch-sync") },
		]);
	});

	it("preserves exact UTF-16 offsets when prompts contain emoji surrogate pairs", () => {
		const prompt = "🚀 commit and /base-branch-sync";
		const matches = findAntigravityPostPositionedSlashCommands(prompt);
		expect(matches).toEqual([{ token: "/base-branch-sync", startIndex: prompt.indexOf("/base-branch-sync") }]);
	});

	it("does not flag leading slash commands or chains of leading slash commands", () => {
		expect(findAntigravityPostPositionedSlashCommands("/base-branch-sync")).toEqual([]);
		expect(findAntigravityPostPositionedSlashCommands("/base-branch-sync commit and handback")).toEqual([]);
		expect(findAntigravityPostPositionedSlashCommands("   /compact /plan commit changes")).toEqual([]);
		expect(findAntigravityPostPositionedSlashCommands("/base-branch-sync\ncommit and /base-branch-sync")).toEqual([]);
	});

	it("ignores file paths, URLs, and unknown single-segment slash paths", () => {
		expect(
			findAntigravityPostPositionedSlashCommands(
				"查看 /Users/realmx/.cline/worktrees/f19a3/cline-kanban 与 /foo-bar/baz 以及 /base-branch-sync.md",
			),
		).toEqual([]);

		expect(
			findAntigravityPostPositionedSlashCommands(
				"参考 https://example.com/base-branch-sync 和 src/base-branch-sync 或 ./base-branch-sync",
			),
		).toEqual([]);

		expect(
			findAntigravityPostPositionedSlashCommands(
				"查看 https://example.com/login?next=/plan 与 https://example.com/?target=/base-branch-sync",
			),
		).toEqual([]);

		expect(
			findAntigravityPostPositionedSlashCommands(
				'请参考 /Users/张三/base-branch-sync、docs/入门/quick-start、查看 /项目/base-branch-sync、[API](/user-profile) 与 [文档](/quick-start "入门")',
			),
		).toEqual([]);

		expect(findAntigravityPostPositionedSlashCommands("检查 /tmp 和 /api 端点")).toEqual([]);
	});

	it("still detects post-positioned skills after leading inline code or on subsequent lines", () => {
		const inlineCodeLeading = "`git commit` /base-branch-sync";
		expect(findAntigravityPostPositionedSlashCommands(inlineCodeLeading)).toEqual([
			{ token: "/base-branch-sync", startIndex: inlineCodeLeading.indexOf("/base-branch-sync") },
		]);

		const slashThenInlineCode = "/plan `git commit` /base-branch-sync";
		expect(findAntigravityPostPositionedSlashCommands(slashThenInlineCode)).toEqual([
			{ token: "/base-branch-sync", startIndex: slashThenInlineCode.indexOf("/base-branch-sync") },
		]);

		// Antigravity 仅在整条消息句首展开 /skill，第二行单独出现的 /base-branch-sync 仍需前置到整条消息开头
		const secondLineSlash = "请先提交\n/base-branch-sync";
		expect(findAntigravityPostPositionedSlashCommands(secondLineSlash)).toEqual([
			{ token: "/base-branch-sync", startIndex: secondLineSlash.indexOf("/base-branch-sync") },
		]);
	});

	it("still detects post-positioned skills when a prompt starts with a filesystem path", () => {
		const prompt = "/Users/realmx/project commit and /base-branch-sync";
		expect(findAntigravityPostPositionedSlashCommands(prompt)).toEqual([
			{ token: "/base-branch-sync", startIndex: prompt.indexOf("/base-branch-sync") },
		]);
	});

	it("ignores slash references inside inline code spans and fenced code blocks", () => {
		expect(findAntigravityPostPositionedSlashCommands("示例：`commit and /base-branch-sync` 不会触发")).toEqual([]);
		expect(
			findAntigravityPostPositionedSlashCommands("示例：\n```text\ncommit and /base-branch-sync\n```\n结束"),
		).toEqual([]);
		expect(
			findAntigravityPostPositionedSlashCommands("示例：\n~~~\ncommit and /plan\n~~~\n以及 ``/base-branch-sync``"),
		).toEqual([]);
	});

	it("prepends deduplicated slash commands non-destructively and is idempotent on re-scan", () => {
		const original = "commit and /base-branch-sync, verify /plan, then /base-branch-sync";
		const matches = findAntigravityPostPositionedSlashCommands(original);
		expect(listUniqueAntigravitySlashCommandTokens(matches)).toEqual(["/base-branch-sync", "/plan"]);

		const prepended = prependAntigravitySlashCommandsToPrompt(original, matches);
		expect(prepended).toBe(`/base-branch-sync /plan\n${original}`);
		expect(findAntigravityPostPositionedSlashCommands(prepended)).toEqual([]);
		expect(prependAntigravitySlashCommandsToPrompt(prepended, [])).toBe(prepended);
	});
});
