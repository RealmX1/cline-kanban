# 产品代码能直接使用 useEffect 吗？

**评估建议（2026-12-19）**　暂缓引入全局禁令。没有本仓采纳该提议的记录，未据此新增规则或迁移代码，效果未知。

## 查阅

lauren · aie · 2026-12-19 · Lauren Tan（SpaceXSI），AI Engineer Code Summit 2026，[All Code Is Slop (Except Mine)](https://ai.engineer/talks/O_zcc6Xl12g-all-code-is-slop-except-mine)。

- [官方 Markdown](https://ai.engineer/talks/O_zcc6Xl12g-all-code-is-slop-except-mine.md) 的 Full transcript，视频 O_zcc6Xl12g [05:34–06:00](https://www.youtube.com/watch?v=O_zcc6Xl12g&t=334s)。讲者承认 Hook 有合理用途，随后描述团队把使用位置限制在 Dune 的部分 API 内，禁止产品代码直接调用。限定范围见 05:53 起。这里讨论的是 useEffect，不能外推为禁止所有副作用。
- 同页 Slides 下的 Nuance tends to lead to slop 可帮助定位。06:02 起是团队自述的效果，未给出可迁移到本仓的对照数据。依据为官方转录与幻灯片说明，未逐帧核验视频。

## 本仓对照

在 fc30fbf0 核对了三处已有行为，均无证据表明源于这场演讲。

- [App](../../../web-ui/src/App.tsx) 直接使用 useEffect 启动草稿会话。[useRuntimeStateStream](../../../web-ui/src/runtime/use-runtime-state-stream.ts) 用它管理 WebSocket，清理时退订、移除监听、清除定时器并关闭连接。这两类调用的职责不同，直接全禁会同时影响两者。
- [Biome 配置](../../../biome.json) 对前端启用了[用户手势检查](../../../grit/relation-user-decision-calls-only-from-explicit-user-gesture-handlers.grit)，拦截 Effect 回调中按命名识别的用户决策函数调用。检查只针对这类调用，间接调用和别名也可能漏检。

若以后反复出现组件订阅泄漏，先复现并区分框架封装与调用方。可比较在组件内修清理逻辑和把订阅收进专用 Hook 两种做法，观察重连、卸载后的剩余连接数及误报。以上仅为重评条件和候选验证方法。
