# ChronoWeave 架构与接口

本文描述清单版本 **0.4.0** 的现行实现。安装、使用与分流说明见 [README](../README.md)；完整类型定义以 `src/types/` 为准。

## 运行边界

ChronoWeave 是 SillyTavern 页面内的纯前端第三方扩展，由 `manifest.json` 加载 `dist/index.js` 和 `dist/style.css`，无需独立后端或服务端插件。模型请求经浏览器直连或宿主 Connection Manager 发出；记忆图谱、Float32 向量与推演账本通过宿主 `/api/files/*` 持久化保存在 `data/<账号>/user/files/`，浏览器 IndexedDB 仅作不可变分片的只读缓存。

生成拦截只操作宿主提供的聊天副本与独立扩展 Prompt 槽位，不改写原聊天正文；MVU 仅为只读输入。从旧版 MemoGraph 升级时，保留既有本地文件前缀（`mg_*`）、宿主设置回退键与 `/mg-*` 命令别名以实现无损兼容。

## 模块职责

| 模块 | 职责 |
| --- | --- |
| `src/index.ts` | 初始化控制器、挂载三域 UI、注册 `chronoweaveGenerateInterceptor`（及 `memographGenerateInterceptor` 兼容别名）、处理停用与卸载 |
| `src/runtime/controller.ts` | 设置归一化、宿主事件监听、抽取队列、异步世界脉搏推演调度、人工覆盖串行写链、双通道生成拦截、章节压缩、备份导入导出与日志 |
| `src/st/hostBridge.ts` | 宿主上下文、账号身份解析、聊天标识、记忆与推演双通道 Prompt 管理（`memograph` / `chronoweave_world`）、Token 计数与连接档案 |
| `src/st/truncator.ts` | 生成类型感知的截断计划、受管正则维护（`[ChronoWeave] 远楼层隐藏不发送截断`）与请求副本裁剪 |
| `src/st/mvuObserver.ts` | MVU 变量快照读取、差异计算与自动抽取等待 |
| `src/st/commands.ts` | 注册 `/cw-*` 斜杠命令（含 `/cw-sim`）与 `/mg-*` 兼容别名 |
| `src/core/extractor.ts` / `ledger.ts` / `timeline.ts` | 记忆抽取、按活跃分支投影、人工覆盖叠加、时间标桩与相对时钟重放 |
| `src/core/recall.ts` / `wireEncoder.ts` / `recallDecider.ts` | 多通道记忆召回（BM25F / PPR / PMI / 向量 / Rerank / Decision 裁判）、分桶预算选择与 `ChronoWeave v1` Wire 编码 |
| `src/core/tensionEngine.ts` | 零 Token 本地叙事张力评估（因果冲击、时间跨度、暗线共振、天命指令与日常冷却阻尼） |
| `src/core/simulationLedger.ts` | 推演增量分支投影、真相优先冲突自检（`reconcileSimulationItem`）、微涟漪本地 tick、统一有效时钟与分支溯源人工覆盖 |
| `src/core/simulationRunner.ts` | 按模块开关裁剪 1–2 跳子图或全景态势（含认知差边），构建推演 Prompt 并严格解析校验 `SimulationTickRecord` |
| `src/core/simulationInjector.ts` | 信息迷雾过滤（严禁 `latent` / `vetoed` / `diverged` 及内部动机外泄）、预算裁剪与 `ChronoWeave World Live` 编码 |
| `src/core/localFileStore.ts` / `storage.ts` | SillyTavern `/api/files/*` 传输层、per-chat `manifest` v2 原子提交、跨标签页 Web Lock 与乐观版本重试、分桶持久化与导入导出 |
| `src/ui/shell/` | 三域分舱壳体（`WorkbenchShell`）、双浮层进度胶囊（`FloatingStatusLayer`）与星盘品牌徽标 |
| `src/ui/domains/memory/` | 记忆域视图（星图、楼层、透视与 4 分段记忆规则） |
| `src/ui/domains/simulation/` | 推演域视图（世界沙盘、人物与势力、因果与事件、推演策略与注入预览） |
| `src/ui/domains/general/` | 通用域视图（模型与渠道总览、防护与兼容、存储与备份、开发日志） |

## 记忆与推演的单一真相契约

1. **权威层级**：`Memory ProjectedGraph (FACT)` > `人工推演覆盖（锁定 / 否决 / 编辑）` > `Simulation 推演产物`。
2. **分支与删楼同轨**：`SimulationDelta.key` 为 `${chatId}::${floorId}::${swipeId}`，每次推演 tick 与每条人工覆盖操作（编辑、锁定、否决、可见度变更、种子取消、时间偏移）均自带完整 `sourcePath` 与单调 `createdAt`。切换 Swipe 时投影自动回档；`MESSAGE_DELETED` 在单次 manifest 原子提交中同步清理 `floorId >= deletedFloorId` 的记忆与推演记录，且对损坏的推演分片执行故障隔离，确保记忆删楼永不被推演故障阻塞。
3. **事实冲突自检**：`reconcileSimulationItem` 在投影阶段以活动记忆图裁决推演条目——关联伏笔结案自动标 `resolved`，伏笔违约、必要 `STATE` 边失效或前提被对端有效 `FACT` 经 `CONTRADICTS` 边反驳时自动标 `diverged`。后续推演更新省略结构依赖字段时自动继承既有依赖，仅显式传空数组时解除。
4. **统一有效时钟**：推演有效时钟以正文 `ProjectedTimeline` 为基准，叠加晚于最近正文显式 `timeMark` 的推演/人工时间偏移（同楼按 `createdAt` 顺序重放）；后续正文若推进时钟，自动接管更早的推演偏移。

## 世界脉搏调度与并发边界

- **抽取后自动脉搏**：楼层抽取落盘并刷新后，若当前对话开启推演与自动脉搏，且无用户手动推演正在执行，本地调用 `evaluateWorldTension`（0 Token）：
  - `idle`：不写盘、不调模型，仅更新运行态 `lastTensionPreview`；
  - `pulse`：落盘 0 Token 本地微涟漪 tick，记录势能变化与冲突自检结果；
  - `ripple` / `epoch`：异步发起后台 LLM 推演，**不阻塞抽取返回也不阻塞用户发送消息**。
- **并发与过期写入防护**：
  - 人工推演覆盖走独立串行写链，不被自动或手动推演取消，并在调用入口固定目标 `sourcePath`；
  - 自动推演让位正在执行的手动推演；
  - 推演落盘前（含聊天写锁内 `shouldProceed` 回调）复核取消信号、聊天身份、消息引用、Swipe 路径、`graphRevision`、`graphContentVersion` 与 `simRevision`，任何事实修订或覆盖变更均会拒绝过期响应落盘；
  - 对历史楼层发起推演时，图谱、推演基线、张力评估与 `sourcePath` 统一切片至目标楼层上界，不穿越读取未来楼层。

## 双通道生成拦截与信息迷雾

`generateInterceptor` 对记忆与推演采用双独立宿主扩展槽位，互不侵占预算：

1. **记忆通道（`memograph`）**：维持原有截断计划、多通道检索、预算收缩与 `ChronoWeave v1` Wire 注入流程。
2. **推演通道（`chronoweave_world`）**：
   - 按本次生成计划排除被 Swipe/重生成重写及尾部隐藏楼层后的楼层上界投影推演账本；
   - 仅运行纯本地 `encodeSimulationInjection`，绝不发起 LLM 请求；
   - 严格过滤 `latent`、`vetoed`、`diverged` 条目，且四组条目一律只读取 `observableSummary`（缺失即跳过，绝不回退内部 `summary` / `goal` / `stance`）；
   - 经宿主 `countTokens` 校核独立 `injectTokenBudget`（计入可选安全围栏），发布前复核推演版本防并发否决泄露；
   - 插件/推演禁用、单对话禁用、`silent` 模式、无有效线索、切换对话、异常或卸载时严格清空 `chronoweave_world`。

## 持久化、并发与兼容

`ChatStorageManifest` 保持 `version: 2` 向后兼容，新增可选 `simMetaFile`（`memograph_<chatHash>_sim_meta_r<rev>_<nonce>.json`）与每 100 楼分桶的 `simChunks`（`memograph_<chatHash>_sim_<bucket>_r<rev>_<nonce>.json`）：

- 记忆与推演共享同一聊天锁（同域共享锁表 + 浏览器 `navigator.locks` 跨标签页互斥）与单次 `manifest` 原子提交；
- 写 `manifest` 前执行乐观 `revision` 校验，冲突自动重读合并重试（最多 5 次）；若写 `manifest` 回执丢失，通过无缓存重读确认引用关系，绝不误删生效分片并在确认己方提交落地后清理旧分片；
- `deleteChat` 采用先删分片、全数清理后再删根 `manifest` 的可重试顺序；
- `GraphExportBundle`（v1）扩展可选 `simulation` 段，导入旧版纯记忆备份时自动清空目标对话的旧推演数据；导入操作在文件读取前锁定目标聊天与账号身份。

## 验证命令

```bash
npm run typecheck
npm test
npm run build
```

测试覆盖记忆抽取与召回、本地文件原子存储与并发冲突、世界脉搏张力评估、推演分支回档与迷雾防泄密、异步推演运行时边界、`/cw-*` 与 `/mg-*` 命令以及极简手动快捷按钮。
