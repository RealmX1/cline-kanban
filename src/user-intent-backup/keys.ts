import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { generateIdentity, identityToRecipient } from "age-encryption";
import { KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION } from "../core/kanban-cli-invocation-environment-actor-claims";
import { seal, unseal } from "./snapshot";

export function userTerminal(env: NodeJS.ProcessEnv) {
	return (
		["Apple_Terminal", "iTerm.app", "WezTerm", "ghostty"].includes(env.TERM_PROGRAM ?? "") &&
		![
			...KANBAN_CLI_INVOCATION_ENVIRONMENT_VARIABLE_NAMES_CLAIMED_FOR_ACTOR_RESOLUTION,
			"KANBAN_HOOK_TASK_ID",
			"KANBAN_RUNTIME_BOUND_CLI_EXECUTABLE_PATH",
			"CLAUDECODE",
			"TMUX",
			"TMUX_PANE",
			"SSH_CONNECTION",
			"SSH_CLIENT",
			"SSH_TTY",
			"ZELLIJ",
			"ZELLIJ_SESSION_NAME",
			"ZELLIJ_PANE_ID",
			"STY",
		].some((k) => env[k])
	);
}

// 只通过匿名管道与系统剪贴板交换，不把内容放进命令参数、环境变量、文件或异常。
export const pasteboardScript = `
ObjC.import('AppKit')
const board = $.NSPasteboard.generalPasteboard
function run(args) {
 if(args[0]==='read') {
  const value=board.stringForType($.NSPasteboardTypeString)
  if(!value.isNil()) $.NSFileHandle.fileHandleWithStandardOutput.writeData(value.dataUsingEncoding($.NSUTF8StringEncoding))
  return
 }
 board.prepareForNewContentsWithOptions($.NSPasteboardContentsCurrentHostOnly)
 if(args[0]==='clear') return
 const item=$.NSPasteboardItem.alloc.init
 const bytes=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
 if(!item.setStringForType('', 'org.nspasteboard.ConcealedType') ||
 !item.setStringForType('', 'org.nspasteboard.TransientType') ||
 !item.setDataForType(bytes,$.NSPasteboardTypeString) || !board.writeObjects($.NSArray.arrayWithObject(item))) throw Error('clipboard')
}`;

function pasteboard(mode: "read" | "write" | "clear", input?: string) {
	const result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", pasteboardScript, mode], {
		input,
		stdio: ["pipe", "pipe", "ignore"],
		timeout: 5000,
		maxBuffer: 8192,
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error("剪贴板不可用");
	return result.stdout.trim();
}

async function confirm(message: string) {
	process.stderr.write(message + "\n");
	const terminal = process.stdin;
	terminal.setRawMode(true);
	try {
		await new Promise<void>((resolve, reject) => {
			const end = () => {
				cleanup();
				reject(new Error("取消"));
			};
			const receive = (chunk: Buffer) => {
				if (chunk.toString() !== "\r" && chunk.toString() !== "\n") return end();
				cleanup();
				resolve();
			};
			const timeout = setTimeout(end, 180_000);
			function cleanup() {
				clearTimeout(timeout);
				terminal.off("data", receive);
				terminal.off("end", end);
			}
			terminal.once("end", end);
			terminal.once("data", receive);
			terminal.resume();
		});
	} finally {
		terminal.setRawMode(false);
		terminal.pause();
	}
}

const systemClipboard = {
	confirm,
	read: () => pasteboard("read"),
	write: (key: string) => pasteboard("write", key),
	clear: () => pasteboard("clear"),
};
type Clipboard = typeof systemClipboard;

export async function withRecoveryKey<T>(use: (identity: string) => Promise<T>, io: Clipboard = systemClipboard) {
	let identity: string;
	try {
		await io.confirm("请从密码管理器重新复制恢复密钥，只按回车。请勿粘贴到终端。");
		identity = io.read();
	} finally {
		io.clear();
	}
	return use(identity);
}

export async function confirmedRecipient(io: Clipboard = systemClipboard) {
	await io.confirm(
		"即将覆盖剪贴板。已请求隐藏内容并限本机使用，第三方工具可能忽略标记。请先暂停剪贴板历史和同步，再按回车。",
	);
	const identity = await generateIdentity();
	const recipient = await identityToRecipient(identity);
	const test = randomBytes(32);
	const encrypted = await seal(recipient, test);
	try {
		io.write(identity);
		await io.confirm("恢复密钥已复制。请存入密码管理器并确认保存，再按回车清空剪贴板。切勿发给任何人。");
	} finally {
		io.clear();
	}
	return withRecoveryKey(async (key) => {
		if (!test.equals(await unseal(key, encrypted))) throw new Error("密钥验证失败");
		return recipient;
	}, io);
}
