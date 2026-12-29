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
  if(!value.isNil() && value.length<=1024) $.NSFileHandle.fileHandleWithStandardOutput.writeData(value.dataUsingEncoding($.NSUTF8StringEncoding))
  return
 }
 if(args[0]==='clear') {
  const bytes=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
  const key=ObjC.unwrap($.NSString.alloc.initWithDataEncoding(bytes,$.NSUTF8StringEncoding))
  const generation=board.changeCount
  const current=board.stringForType($.NSPasteboardTypeString)
  if(!current.isNil() && current.length<=1024 && ObjC.unwrap(current).trim()===key && board.changeCount===generation) board.clearContents
  return
 }
 board.prepareForNewContentsWithOptions($.NSPasteboardContentsCurrentHostOnly)
 const item=$.NSPasteboardItem.alloc.init
 const bytes=$.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
 if(!item.setStringForType('', 'org.nspasteboard.ConcealedType') ||
 !item.setStringForType('', 'org.nspasteboard.TransientType') ||
 !item.setDataForType(bytes,$.NSPasteboardTypeString) || !board.writeObjects($.NSArray.arrayWithObject(item))) throw Error('clipboard')
}`;

function pasteboard(mode: "read" | "write" | "clear", input?: string) {
	const clearing = mode === "clear";
	for (let attempt = 0; attempt < (clearing ? 2 : 1); attempt++) {
		const result = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", pasteboardScript, mode], {
			input,
			stdio: ["pipe", "pipe", "ignore"],
			timeout: 5000,
			maxBuffer: 8192,
			encoding: "utf8",
			// Node 22 的 spawnSync 支持未在同步接口类型中声明的 detached。
			// 清理子进程必须离开终端前台进程组，避免与父进程同时收到 SIGINT / SIGHUP。
			...(clearing ? { detached: true } : {}),
		});
		if (result.status === 0) return result.stdout.trim();
	}
	if (clearing) process.stderr.write("剪贴板里可能还有恢复密钥，请复制别的内容盖掉。\n");
	throw new Error("剪贴板不可用");
}

async function confirm(message: string, signal?: AbortSignal) {
	signal?.throwIfAborted();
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
				signal?.removeEventListener("abort", end);
				terminal.off("data", receive);
				terminal.off("end", end);
				terminal.off("error", end);
			}
			signal?.addEventListener("abort", end);
			terminal.once("error", end);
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
	clear: (key: string) => pasteboard("clear", key),
};
type Clipboard = typeof systemClipboard;

// 从写入或准备复制开始，到剪贴板端比对、清理完毕才解除保护。连续信号不会抢先退出。
async function withClipboardProtection<T>(action: (signal: AbortSignal) => Promise<T>) {
	const controller = new AbortController();
	const cancel = () => controller.abort();
	const signals = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
	for (const name of signals) process.on(name, cancel);
	try {
		const value = await action(controller.signal);
		controller.signal.throwIfAborted();
		return value;
	} finally {
		for (const name of signals) process.off(name, cancel);
	}
}

export async function withRecoveryKey<T>(
	use: (identity: string) => Promise<T>,
	io: Clipboard = systemClipboard,
	expected?: string,
) {
	const identity = await withClipboardProtection(async (signal) => {
		let copied: string | undefined;
		try {
			await io.confirm("请从密码管理器重新复制恢复密钥，只按回车。请勿粘贴到终端。", signal);
			copied = io.read();
			return copied;
		} finally {
			const key = copied ?? expected ?? io.read();
			if (/^AGE-SECRET-KEY-(?:PQ-)?1[A-Z0-9]+$/u.test(key)) io.clear(key);
		}
	});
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
	await withClipboardProtection(async (signal) => {
		try {
			io.write(identity);
			await io.confirm("恢复密钥已复制。请存入密码管理器并确认保存，再按回车清空剪贴板。切勿发给任何人。", signal);
		} finally {
			io.clear(identity);
		}
	});
	return withRecoveryKey(
		async (key) => {
			if (!test.equals(await unseal(key, encrypted))) throw new Error("密钥验证失败");
			return recipient;
		},
		io,
		identity,
	);
}
