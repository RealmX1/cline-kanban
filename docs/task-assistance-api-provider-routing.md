# 任务辅助 AI 的 API 主备路由

项目归属、查卡召回、查卡解释、任务起名、关系建议及后台关系分诊统一使用 API 单轮分析，任务本体的执行 Agent 不变。项目归属与查卡召回有独立用途标识，后续 Decision Model 由任务 `24b78` 选型与启用。

## 实施合同

- 范围：共享请求层、持久路由与恢复状态、上述辅助用途、项目归属轻量材料、设置页和诊断契约。
- 验收：每阶段每家最多一次请求；取消零备用调用；结构与身份校验在切换前完成；恢复条件跨重启保存；不支持图片时不得删图请求。
- 边界：不替换任务 Agent，不自动采纳项目变更，不改变身份、分支或权限门禁；不启用 Decision Model，不修改项目归属开关的默认值。
- 集成：保留 `fccbf` 的项目归属开关及文档。关闭时由创建、保存和启动入口跳过归属请求；显式归属 API 不替用户打开开关。

## 配置和协议

设置页「AI 与播报」先添加 Provider 档案，再选择共享首选和备用；每个用途可继承或独立选择 Provider、模型与推理强度。档案提供端点和凭据来源，模型绑定可沿用档案默认值。支持 DeepSeek、MiniMax、OpenAI、Anthropic、Google Gemini、OpenRouter 的 SDK 预设和自定义 OpenAI 兼容端点。模型候选来自随代码发布的 Models.dev 快照，更新命令为 `node scripts/update-auxiliary-ai-provider-catalog.mjs`。语音继续使用浏览器、DeepInfra 或阿里百炼。

`kanban-model-provider-settings.json` 的 `auxiliaryAi` 保存共享路由、用途覆盖和编辑后的 System Prompt。已有主备与显式用途绑定在读取旧设置时映射，凭据记录继续由原 Provider 档案持有。升级时保留通知和独立任务草稿已有的隐式路由。用户可以为单个用途选择「使用共享配置」，也可以通过更新共享路由一次接管全部未覆盖用途。默认主备仍为 MiniMax 和 DeepSeek。环境变量和系统钥匙串继续可用。自定义端点被路由引用时，须解除绑定再清除端点。

用途提示词可查看、编辑和恢复内置内容。API 调用只使用该用途的提示词，由调用点继续提供上下文、输入和输出约束。Coding Agent 的 Harness 提示词配置独立。默认推理规则保留 DeepSeek 的非思考模式、MiniMax M3 的关闭思考和 M3.1 的 `low` 档位。模型档位和最终回包由适配器映射，Kanban 继续校验最终 JSON 与业务身份。图片能力由所选模型和档案覆盖决定，图片随兼容的候选完整传递。

留空标题建卡时，先持久化从输入派生的标题，再异步检查起名路由。首选与备用均未配置时浏览器显示轻提示，正常保存与启动流程独立完成。检查不产生模型请求。配置生效后，已有任务仍可用名称旁的 AI 按钮重新生成。

## 有界恢复与审计

起名和项目归属每家默认 15 秒，查卡各阶段和关系分析每家默认 60 秒。网络、超时、服务商错误、JSON/schema、业务身份校验失败可切换备用，每家每阶段最多一次；主备相同只调用一次。取消直接结束，不触发备用或新冷却。

备用具备凭据、端点和模型且支持本轮输入时，首选失败后按实际配置冷却 60 秒，恢复条件保存在 `task-assistance-model-routing/provider-recovery-state.json`。有可用备用的新请求会读取冷却状态，冷却期间尝试备用，届满后的下一次请求重验首选。路由、端点、模型或凭据变化会改变配置指纹，立即绕过旧冷却。恢复记录只存配置指纹与近期失败，历史尝试另存轮转诊断 journal。恢复文件损坏或暂不可写时记录诊断，继续有界请求，下次读写自动重建。

`task-assistance-routing` journal 记录尝试和跳过，`model-provider-usage` 记录实际模型请求。包括用途、阶段、操作 ID、provider、请求和实际模型、耗时、输入/输出 token、缓存读写、稳定前缀哈希、失败和降级原因。缓存字段遵从 [MiniMax 返回字段](https://platform.minimax.io/docs/api-reference/text-prompt-caching)，缺失显示“未知”，不会补零。查卡同时把逐次尝试持久保存到轮次，旧历史无需迁移。

## 项目归属材料

完整注册项目列表始终保留。每项目最多三条相关的非 Trash 标题，没有匹配时按最近更新时间补足；每条最多 120 字符，标题示例序列化总预算 12,000 字符。预算不足时减少示例，不裁项目列表。新任务正文完整进入本次查询。独立收集器只读取注册目录及看板标题，不调用通知归档、会话或重型共享 Context 收集器。

项目建议仍须用户选择；无证据保持当前项目，模型返回未注册项目视为无效并尝试备用。两家不可用时保持原有失败提示与保留已选项目的交互。

## 验证入口

`task-assistance-model-provider-routing.test.ts` 覆盖主备、取消、冷却、配置变化、图片、协议参数和未知用量。`task-project-assignment-lightweight-context.test.ts` 覆盖完整列表、标题排序与预算及背景材料减少至少 90%。`task-project-assignment-single-turn-analysis.integration.test.ts` 验证真实本机 HTTP、完整新正文、零重材料收集与零 CLI 启动。

查卡与分诊的既有集成用例改为隔离 HTTP fixture，保留多轮、候选身份、重启、幂等和关系账本验收。`task-assistance-model-provider-routing-settings.spec.ts` 验证桌面和手机设置保存/取消，`task-lookup-workbench.spec.ts` 验证查卡、图片与追问。浏览器可设置 `KANBAN_PLAYWRIGHT_WEB_UI_PORT` 使用独占 Vite 端口。
