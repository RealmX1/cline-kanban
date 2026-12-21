export interface SendTerminalInputOptions {
	appendNewline?: boolean;
	mode?: "type" | "paste";
	preferTerminal?: boolean;
	// 快捷脚本只向已核验的前台 Shell 写入，连接失效时禁止回落到运行时盲发。
	requireTerminalInputSuccess?: boolean;
}
