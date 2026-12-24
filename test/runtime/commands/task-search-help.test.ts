import { Command } from "commander";
import { expect, it } from "vitest";
import { registerTaskCommand } from "../../../src/commands/task";

it("搜索帮助用同一对引号传入多词查询，说明词项匹配的范围", () => {
	let output = "";
	const program = new Command().configureOutput({
		writeOut: (chunk) => {
			output += chunk;
		},
	});
	registerTaskCommand(program);
	const task = program.commands.find((command) => command.name() === "task");
	task?.commands.find((command) => command.name() === "search")?.outputHelp();
	expect(output).toContain('task search "草稿 切换 保存"');
	expect(output).toContain("完整标识符可单独搜");
	expect(output).toContain("同一对引号");
	expect(output).toContain("可能只含部分关键词");
	expect(output).toContain("hits[].excerpt");
});
