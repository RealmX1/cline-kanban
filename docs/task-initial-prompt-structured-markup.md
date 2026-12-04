# Initial Prompt 正文结构与创建记录

Initial Prompt 通过现有 `prompt` 字符串保存，并作为任务正文投递给 PTY 或 ACP。用户指定极简正文时可只写一行。复杂任务按需使用 `## 目标`、`## 交付`、`## 约束`、`## 验收`、`## 执行背景`、`## 待决事项`，节内允许三级到六级标题。

共享起草指导由 `renderTaskInitialPromptAuthoringAndStartupSettingsGuidance()` 提供。Task、Sidebar 和独立任务草稿生成复用这份指导。完整示例及授权边界见[任务起草与启动设置](agent-guidance/task-authoring-and-startup-settings.md)。

## 程序读取

`task get` 与 `task get-current-task` 返回未经改写的 `task.prompt`。只读字段 `initialPromptStructure` 使用 CommonMark 识别根级 Markdown 标题，在存在约定二级标题时返回 `format: "markdown_sections_v1"`、前言 `preamble` 和按正文顺序排列的 `sections`。每节含 `heading`、`depth`、`body` 和 `children`，省略两端的空行并保留正文缩进。引用与代码围栏中的标题仍属于正文。纯文本与旧 XML 的结构投影为 `null`。

## 创建记录

`taskCreationOrigin` 保留创建者、派生来源和可查的建卡快照。`resolvedStartupSettings` 是创建时解析的值及来源。`sourceRequestReference` 指向留档的来源。Codex 建卡时记录不含转录路径的 `codex_native_tool_call` 引用，所属实例成功核对原生输入后，原文查询返回 `codex_native_turn_input` 及对应引用。在所属实例的当前任务中，`task get-current-task --include-source-request` 显式读取记录的原文。受管 Codex 来源用建卡时的原生会话和工具调用标识定位转录。查询返回同回合、该工具调用开始前的最近原生输入。工具仍在运行、已早于建卡结束、原件不完整或超出回读范围时返回 `null`，可在来源工具退出后重查。独立任务来源绑定到 Web 表单实际编辑过的分出说明。原文查询最多返回 64 KiB。建卡时已知的设置来源随值记录，客户端仅提交值时将缺失的来源记为 `unknown`。仅为留档的建卡入口记录已有或静态已知的默认模型，其他默认模型保留为未知。来源记录用于复核，对是否获准执行仍应查看真实用户授权。

独立任务的材料目录、工作树基线和继承状态由 `independentTaskCreationProvenance` 保存，并随单卡 CLI 查询返回。有需要时查阅。会话关系摘要继续走原来的启动指导，创建记录和解析结构由查询接口提供。

## 历史兼容

现有以 `## TLDR` 和 `<task-initial-prompt schema-version="1">` 组织的正文、手写内容和已有转录按原样保留。新规则作用于新的起草和建卡，旧任务可继续查阅原文。未记录的历史来源和设置保持未知，续跑沿用已有的原生恢复路径。
