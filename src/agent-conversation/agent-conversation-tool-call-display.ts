export interface AgentConversationToolCallDisplay {
	toolName: string;
	inputSummary: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatArraySummary(values: unknown[]): string | null {
	if (values.length === 0) {
		return null;
	}
	const first = String(values[0]).split("\n")[0]?.trim();
	if (!first) {
		return null;
	}
	return values.length > 1 ? `${first} (+${values.length - 1} more)` : first;
}

function formatArrayList(values: unknown[]): string | null {
	const items = values
		.map((value) => String(value).split("\n")[0]?.trim())
		.filter((value): value is string => Boolean(value));

	if (items.length === 0) {
		return null;
	}

	return items.join(", ");
}

function normalizeToolName(toolName: string): string {
	return toolName.toLowerCase().replace(/[^a-z]/g, "");
}

function normalizeDisplayToolName(toolName: string | null | undefined): string {
	if (typeof toolName !== "string") {
		return "unknown";
	}
	const trimmed = toolName.trim();
	return trimmed.length > 0 ? trimmed : "unknown";
}

function summarizeStringInput(input: string): string | null {
	const firstLine = input.split("\n").find((line) => line.trim().length > 0);
	return firstLine ? firstLine.trim().slice(0, 120) : null;
}

function appendReadFileSummary(summaries: string[], value: unknown): void {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.length > 0) {
			summaries.push(trimmed);
		}
		return;
	}

	if (!isRecord(value)) {
		return;
	}

	const path =
		typeof value.path === "string"
			? value.path.trim()
			: typeof value.Path === "string"
				? value.Path.trim()
				: typeof value.file_path === "string"
					? value.file_path.trim()
					: typeof value.filePath === "string"
						? value.filePath.trim()
						: typeof value.file === "string"
							? value.file.trim()
							: typeof value.TargetFile === "string"
								? value.TargetFile.trim()
								: typeof value.AbsolutePath === "string"
									? value.AbsolutePath.trim()
									: "";
	if (path.length === 0) {
		return;
	}

	const startLine = Number.isInteger(value.start_line)
		? Number(value.start_line)
		: Number.isInteger(value.StartLine)
			? Number(value.StartLine)
			: Number.isInteger(value.offset)
				? Number(value.offset)
				: null;
	const endLine = Number.isInteger(value.end_line)
		? Number(value.end_line)
		: Number.isInteger(value.EndLine)
			? Number(value.EndLine)
			: Number.isInteger(value.limit) && startLine !== null
				? startLine + Number(value.limit) - 1
				: null;

	if (startLine === null && endLine === null) {
		summaries.push(path);
		return;
	}

	const start = startLine ?? 1;
	const end = endLine ?? "EOF";
	summaries.push(`${path}:${start}-${end}`);
}

function summarizeApplyPatchInput(patchText: string): string | null {
	const files: string[] = [];
	for (const line of patchText.split("\n")) {
		const match = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/.exec(line.trim());
		if (match?.[1]) {
			files.push(match[1].trim());
		}
	}
	if (files.length === 0) {
		return summarizeStringInput(patchText);
	}
	return formatArraySummary(Array.from(new Set(files)));
}

function extractReadFileSummaries(input: unknown): string[] {
	const summaries: string[] = [];

	if (typeof input === "string") {
		appendReadFileSummary(summaries, input);
		return Array.from(new Set(summaries));
	}

	if (Array.isArray(input)) {
		for (const value of input) {
			appendReadFileSummary(summaries, value);
		}
		return Array.from(new Set(summaries));
	}

	if (!isRecord(input)) {
		return summaries;
	}

	appendReadFileSummary(summaries, input);

	const filePaths = input.file_paths;
	if (typeof filePaths === "string") {
		appendReadFileSummary(summaries, filePaths);
	} else if (Array.isArray(filePaths)) {
		for (const value of filePaths) {
			appendReadFileSummary(summaries, value);
		}
	}

	const files = input.files;
	if (Array.isArray(files)) {
		for (const value of files) {
			appendReadFileSummary(summaries, value);
		}
	} else if (files !== undefined) {
		appendReadFileSummary(summaries, files);
	}

	return Array.from(new Set(summaries));
}

function parseToolInput(input: unknown): unknown {
	if (typeof input !== "string") {
		return input;
	}

	try {
		return JSON.parse(input) as unknown;
	} catch {
		return input;
	}
}

/**
 * Maps a `kanban task <subcommand>` to a human-friendly display label.
 */
const KANBAN_SUBCOMMAND_LABELS: Record<string, string> = {
	create: "Creating task",
	trash: "Moving task to done",
	done: "Moving task to done",
	delete: "Deleting task",
	start: "Starting task",
	update: "Updating task",
	list: "Listing tasks",
};

/**
 * Detects whether a command string is a kanban task CLI invocation and returns
 * a friendly display override. The command may be prefixed with a full node
 * binary path (e.g. `'/opt/homebrew/.../node' '/opt/.../cli.js' task create ...`)
 * or a simple `kanban task create ...`.
 */
function resolveKanbanCommandDisplay(command: string): AgentConversationToolCallDisplay | null {
	if (!/kanban/i.test(command)) {
		return null;
	}
	const taskSubcommandMatch = command.match(/\btask\s+(create|trash|done|delete|start|update|list)\b/);
	if (!taskSubcommandMatch?.[1]) {
		return null;
	}

	const subcommand = taskSubcommandMatch[1];
	const label = KANBAN_SUBCOMMAND_LABELS[subcommand];
	if (!label) {
		return null;
	}

	let inputSummary: string | null = null;

	if (subcommand === "create") {
		const promptMatch = command.match(/--prompt\s+(?:"([^"]*)"|'([^']*)'|(\S+))/);
		const prompt = promptMatch?.[1] ?? promptMatch?.[2] ?? promptMatch?.[3] ?? null;
		if (prompt) {
			inputSummary = prompt.length > 80 ? `${prompt.slice(0, 80)}…` : prompt;
		}
	} else if (subcommand === "list") {
		const columnMatch = command.match(/--column\s+(?:"([^"]*)"|'([^']*)'|(\S+))/);
		const column = columnMatch?.[1] ?? columnMatch?.[2] ?? columnMatch?.[3] ?? null;
		if (column) {
			inputSummary = column;
		}
	} else {
		// trash, delete, start, update — show the task ID or column
		const taskIdMatch = command.match(/--task-id\s+(?:"([^"]*)"|'([^']*)'|(\S+))/);
		const taskId = taskIdMatch?.[1] ?? taskIdMatch?.[2] ?? taskIdMatch?.[3] ?? null;
		if (taskId) {
			inputSummary = shortId(taskId);
		} else {
			const columnMatch = command.match(/--column\s+(?:"([^"]*)"|'([^']*)'|(\S+))/);
			const column = columnMatch?.[1] ?? columnMatch?.[2] ?? columnMatch?.[3] ?? null;
			if (column) {
				inputSummary = column;
			}
		}
	}

	return { toolName: label, inputSummary };
}

/** Truncate a UUID-style ID to its first 6 characters for display. */
function shortId(id: string): string {
	const trimmed = id.trim();
	return trimmed.length > 6 ? trimmed.slice(0, 6) : trimmed;
}

function summarizeParsedToolInput(toolName: string, input: unknown): string | null {
	if (input === null || input === undefined) {
		return null;
	}

	const normalizedToolName = normalizeToolName(toolName);

	if (
		normalizedToolName === "readfiles" ||
		normalizedToolName === "readfile" ||
		normalizedToolName === "read" ||
		normalizedToolName === "viewfile"
	) {
		const readFileSummaries = extractReadFileSummaries(input);
		if (readFileSummaries.length > 0) {
			return formatArrayList(readFileSummaries);
		}
		if (normalizedToolName === "readfiles") {
			return null;
		}
	}

	if (normalizedToolName === "applypatch") {
		if (typeof input === "string") {
			return summarizeApplyPatchInput(input);
		}
		if (isRecord(input) && typeof input.patch === "string") {
			return summarizeApplyPatchInput(input.patch);
		}
	}

	if (isRecord(input)) {
		const record = input;

		switch (normalizedToolName) {
			case "runcommands": {
				if (Array.isArray(record.commands)) {
					return formatArraySummary(record.commands);
				}
				break;
			}
			case "bash":
			case "execcommand":
			case "shellcommand":
			case "runcommand":
			case "runshellcommand":
			case "shell": {
				const commandValue =
					typeof record.cmd === "string"
						? record.cmd
						: typeof record.command === "string"
							? record.command
							: typeof record.CommandLine === "string"
								? record.CommandLine
								: null;
				if (commandValue && commandValue.trim().length > 0) {
					return summarizeStringInput(commandValue);
				}
				break;
			}
			case "edit":
			case "editfile":
			case "write":
			case "writefile":
			case "writetofile":
			case "multiedit":
			case "replacefilecontent":
			case "multireplacefilecontent": {
				const fileSummaries = extractReadFileSummaries(record);
				if (fileSummaries.length > 0) {
					return formatArrayList(fileSummaries);
				}
				break;
			}
			case "grep":
			case "grepsearch":
			case "glob":
			case "findbyname": {
				const pattern =
					typeof record.pattern === "string"
						? record.pattern.trim()
						: typeof record.Query === "string"
							? record.Query.trim()
							: typeof record.Pattern === "string"
								? record.Pattern.trim()
								: typeof record.query === "string"
									? record.query.trim()
									: "";
				const target =
					typeof record.path === "string"
						? record.path.trim()
						: typeof record.SearchPath === "string"
							? record.SearchPath.trim()
							: typeof record.SearchDirectory === "string"
								? record.SearchDirectory.trim()
								: "";
				if (pattern && target) {
					return `${pattern} in ${target}`.slice(0, 120);
				}
				if (pattern) {
					return pattern.slice(0, 120);
				}
				if (target) {
					return target.slice(0, 120);
				}
				break;
			}
			case "searchcodebase": {
				if (Array.isArray(record.queries)) {
					return formatArraySummary(record.queries);
				}
				break;
			}
			case "searchweb":
			case "websearch": {
				const query =
					typeof record.query === "string"
						? record.query.trim()
						: typeof record.Query === "string"
							? record.Query.trim()
							: "";
				if (query) {
					return query.slice(0, 120);
				}
				break;
			}
			case "webfetch":
			case "readurlcontent": {
				const url =
					typeof record.url === "string"
						? record.url.trim()
						: typeof record.Url === "string"
							? record.Url.trim()
							: "";
				if (url) {
					return url.slice(0, 120);
				}
				break;
			}
			case "editor": {
				const path = record.path;
				const command = record.command;
				if (typeof path === "string") {
					return typeof command === "string" ? `${command} ${path}` : path;
				}
				break;
			}
			case "fetchwebcontent": {
				if (Array.isArray(record.requests) && record.requests.length > 0) {
					const first = record.requests[0];
					if (typeof first === "object" && first !== null && "url" in first) {
						const url = String((first as Record<string, unknown>).url);
						return record.requests.length > 1 ? `${url} (+${record.requests.length - 1} more)` : url;
					}
				}
				break;
			}
			case "skills": {
				if (typeof record.skill === "string") {
					return record.skill;
				}
				break;
			}
			case "askquestion":
			case "askuserquestion":
			case "requestuserinput":
			case "requestuserinputasync": {
				if (typeof record.question === "string") {
					return record.question.split("\n")[0] ?? null;
				}
				if (Array.isArray(record.questions) && record.questions.length > 0) {
					const first = record.questions[0];
					if (typeof first === "object" && first !== null) {
						const qRecord = first as Record<string, unknown>;
						const qText =
							typeof qRecord.question === "string"
								? qRecord.question
								: typeof qRecord.header === "string"
									? qRecord.header
									: null;
						if (qText) {
							const firstLine = qText.split("\n")[0] ?? qText;
							return record.questions.length > 1
								? `${firstLine} (+${record.questions.length - 1} more)`
								: firstLine;
						}
					}
				}
				break;
			}
		}

		for (const value of Object.values(record)) {
			if (typeof value === "string" && value.trim().length > 0) {
				return value.trim().split("\n")[0]?.slice(0, 120) ?? null;
			}
			if (Array.isArray(value) && value.length > 0 && typeof value[0] === "string") {
				return formatArraySummary(value);
			}
		}
	}

	if (typeof input === "string") {
		return summarizeStringInput(input);
	}

	return null;
}

/**
 * Resolves a kanban-friendly display from run_commands input when the command
 * is a kanban task CLI invocation. Returns null for non-kanban commands.
 */
function resolveKanbanRunCommandDisplay(input: unknown): AgentConversationToolCallDisplay | null {
	if (!isRecord(input)) {
		return null;
	}
	const commands = input.commands;
	if (!Array.isArray(commands) || commands.length === 0) {
		return null;
	}
	for (const cmd of commands) {
		const display = resolveKanbanCommandDisplay(String(cmd));
		if (display) {
			return display;
		}
	}
	return null;
}

export function getAgentConversationToolCallDisplay(
	toolName: string | null | undefined,
	input: unknown,
): AgentConversationToolCallDisplay {
	const normalizedToolName = normalizeDisplayToolName(toolName);
	const parsedInput = parseToolInput(input);

	if (normalizeToolName(normalizedToolName) === "runcommands") {
		const kanbanDisplay = resolveKanbanRunCommandDisplay(parsedInput);
		if (kanbanDisplay) {
			return kanbanDisplay;
		}
	}

	return {
		toolName: normalizedToolName,
		inputSummary: summarizeParsedToolInput(normalizedToolName, parsedInput),
	};
}

export function formatAgentConversationToolCallLabel(
	toolName: string | null | undefined,
	inputSummary: string | null | undefined,
): string {
	const normalizedToolName = normalizeDisplayToolName(toolName);
	const normalizedInputSummary = typeof inputSummary === "string" ? inputSummary.trim() : "";
	return normalizedInputSummary ? `${normalizedToolName}(${normalizedInputSummary})` : normalizedToolName;
}
