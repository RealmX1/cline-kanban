# 工程实践参考清单

按问题选读。每组的短名用于检索，链接指向作者、主办方或项目维护者。清单只说明去哪里查，收录不代表本仓采用。首批核对日期为 2026-12-19。

## matt · Matt Pocock

**怎样从模糊需求走到可测的改动？** [mattpocock/skills](https://github.com/mattpocock/skills) 的 Engineering 目录覆盖设计追问、领域建模、拆分任务、TDD 和排障。可从 [grill-with-docs](https://github.com/mattpocock/skills/blob/349eb107553f051004ac8fb48323ba4e0e804193/skills/engineering/grill-with-docs/SKILL.md) 看提问和维护术语如何配合。

技能之间有调用关系。复用前确认相关技能、文档位置和问题跟踪方式，单拷一个入口可能缺少执行步骤。

## lauren · Lauren Tan

**怎样让 Agent 少犯重复错误？** [本人账号 poteto](https://github.com/poteto) 与 [大会讲者页](https://ai.engineer/speakers/lauren-tan) 可互查身份。SpaceXSI 是大会标注的组织。看 [cursor/plugins 中的 pstack](https://github.com/cursor/plugins/tree/main/pstack) 了解调查、并行审查、简化代码和[按复现证据修缺陷](https://github.com/cursor/plugins/blob/37a77f767cd0a409a746e00bff005f6a9166d218/pstack/skills/poteto-mode/playbooks/bug-fix.md#L1-L10)。

[插件署名](https://github.com/cursor/plugins/blob/37a77f767cd0a409a746e00bff005f6a9166d218/pstack/.cursor-plugin/plugin.json)可核对作者。工作流包含 Cursor 特有工具，讲者在其他团队介绍的框架约束需单独取证。

## aie · AI Engineer Summit

**其他团队怎样设计 Agent、评测与工程流程？** 从 [AI Engineer](https://ai.engineer/) 的 Talks 按场次和讲者找案例，用[官方数据指南](https://ai.engineer/data)查讲稿、幻灯片和带时间码的转录。例如 [Code Summit 2026 的 All Code Is Slop (Except Mine)](https://ai.engineer/talks/O_zcc6Xl12g-all-code-is-slop-except-mine)。

站点汇集多场活动，引用要保留具体场次。摘要、幻灯片解说与讲者原话证据不同，素材可能不齐，个案效果需要本地复验。

## openrig · OpenRig

**多 Agent 接力时谁持有任务，何时算交接？** [项目说明](https://openrig.dev/what-is)与 [mvschwarz/openrig](https://github.com/mvschwarz/openrig) 覆盖持久团队、角色、共享上下文和队列。读 [Workflow Runtime 的事务与投递边界](https://github.com/mvschwarz/openrig/blob/08516bc754890bf2eb87d6ea7f3de7384303d5ed/docs/as-built/architecture/workflow-runtime.md#L216-L235)。

前序关闭、后继创建和唤醒意图可以一起提交。终端投递随后发生，接收方是否消费还需独立证据。

## orca · Orca

**并行开发的工作树到底隔离了什么？** [产品入口](https://orca.dev/)与 [stablyai/orca](https://github.com/stablyai/orca) 覆盖并行 Agent、远端工作区和多端接续。看 [Worktrees 的共享目录与忽略文件](https://github.com/stablyai/orca/blob/34c5d01ed2a7bcb63c57e55c71f23f328b808d61/docs/site/content/docs/model/worktrees.mdx#L42-L54)。

克隆复制、普通复制和软链的写入影响不同，受文件系统与配置制约。清理前仍需查当前工作树真实路径。

## hermes · Hermes Agent

**怎样跨会话复用经验，同时控制上下文大小？** [NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent) 覆盖记忆、会话检索和技能维护。[Skills System](https://hermes-agent.nousresearch.com/docs/user-guide/features/skills) 介绍从长资料提炼索引、按需加载和合并同主题更新。

其学习命令和读取工具依赖 Hermes 环境。提炼后的笔记仍需能回到原文，重复读取也无法证明实践有效。

## anthropic · Anthropic / Claude Code

**主流 Harness 怎样用事件流与长运行交接减少 LLM 轮询？** [Claude Code Tools Reference](https://code.claude.com/docs/en/tools-reference.md) 的 Monitor tool 章节、[Scheduled Tasks](https://code.claude.com/docs/en/scheduled-tasks.md)（2026-12-19 核对）与 [Prompt Caching](https://code.claude.com/docs/en/prompt-caching.md#which-ttl-each-request-gets)（2026-12-20 核对）介绍后台事件流监听、Channels 推送、不同 Prompt Cache TTL 下的定时节拍权衡，以及会话恢复不重启后台监控的边界；[Effective Harnesses for Long-Running Agents](https://www.anthropic.com/engineering/effective-harnesses-for-long-running-agents)（2026-12-19 核对）介绍通过初始化 Agent、进度文件与 git 历史衔接跨窗口长运行工作。

具体工具名、超时上限（如 Monitor 默认 5 分钟、最长 30 分钟）和恢复限制绑定 Claude Code，迁移到其他 Harness 时需对齐其原生后台原语或外部持久监督器。

## 扩充

新增来源或明显扩大既有覆盖前，先给用户看一手入口、要解决的问题、相比现有条目增加的内容与局限，获认可后再收录。既有范围内可随研究补章节、时间码和更正。保持短名稳定，清单单独提交。
