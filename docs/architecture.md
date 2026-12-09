# MemoGraph 架构与接口

本文描述清单版本 **0.3.0** 的现行实现。安装、使用与排查见 [README](../README.md)；完整类型定义以 `src/types/` 为准。

## 运行边界

MemoGraph 是 SillyTavern 页面内的第三方扩展，由 `manifest.json` 加载 `dist/index.js` 和 `dist/style.css`，无需独立插件后端。模型请求通过浏览器直连或宿主 Connection Manager 发出；图谱与向量通过宿主 `/api/files/*` 持久化保存在 SillyTavern 本地目录 `data/<账号>/user/files/`，检索与图谱投影在浏览器本地执行，浏览器 IndexedDB 仅作为不可变分片的极薄只读缓存。

生成时仅操作宿主提供的聊天副本与独立扩展 Prompt，不改写原聊天正文；MVU 仅为只读输入，插件不替角色卡写回变量。

## 模块职责

| 模块 | 职责 |
| --- | --- |
| `src/index.ts` | 初始化并导出控制器，挂载 UI，暴露 `memographGenerateInterceptor`，处理停用与卸载 |
| `src/runtime/controller.ts` | 设置、宿主事件监听、抽取队列与取消、指纹校验、投影刷新、召回编排、章节压缩、人工修正、备份与旧缓存清理 |
| `src/st/hostBridge.ts` | 宿主上下文、账号身份解析、聊天标识、事件、扩展 Prompt、Token 计数、请求头与连接档案 |
| `src/st/truncator.ts` | 生成类型感知的发送/截断计划、受管正则维护与聊天副本裁剪 |
| `src/st/mvuObserver.ts` | MVU 变量读取、差异对比、事件归属、延迟复扫与自动抽取更新等待 |
| `src/st/commands.ts` | 注册 `/mg-*` 斜杠命令 |
| `src/core/tagCleaner.ts` | 按序执行标签与正则清洗规则，输出清洗正文、分流通道、移除片段及警告 |
| `src/core/hash.ts` | 正文、变量、联读用户输入、聊天标识及结构化数据的稳定哈希指纹 |
| `src/core/llmClient.ts` | LLM、Embedding、Rerank 协议客户端、流式解析、超时/取消与兼容旁路传输 |
| `src/core/llmGuard.ts` | 副模型请求防护模板（提示词、工具封装、垫片、随机盐、Wire 转义、拒答重试）与外部防护插件检测 |
| `src/core/contextSelector.ts` | 长对话抽取上下文预算裁剪（按相关性筛选实体、事件、边与未闭伏笔） |
| `src/core/extractor.ts` | 构造抽取输入、解析模型 JSON、校验引用、归一实体与来源、生成 `FloorDelta` 与向量 |
| `src/core/timeline.ts` | 楼层时间标桩解析与相对时钟重放（天/时段/大跨度/历法注脚） |
| `src/core/localFileStore.ts` | SillyTavern `/api/files/*` 传输层、per-chat `manifest` 原子提交、Delta/Meta JSON 与 `MGV2` Float32 二进制向量分片编解码，以及只读分片缓存接口 |
| `src/core/storage.ts` | 基于 `localFileStore` 的统一存储门面、按聊天的并发锁、旧浏览器 `memograph-v1` 自动无损迁移、按账号清理旧缓存、JSON 导入导出与快照管理 |
| `src/core/ledger.ts` | 按当前聊天楼层/Swipe 路径投影 Delta，叠加人工修正、实体合并、锁定、删除与时间线 |
| `src/core/tokenizer.ts` | 中英文分词、否定词处理与实体 Token 归一化 |
| `src/core/bm25.ts` / `bm25f.ts` | 基础词法打分与多字段加权 BM25F 倒排检索 |
| `src/core/retrievalIndex.ts` | 面向事件、实体、原文片段与章节弧的统一内存检索索引与指纹缓存 |
| `src/core/associativeIndex.ts` | 基于共现 PMI 的实体/概念联想扩展索引 |
| `src/core/relationGraph.ts` / `ppr.ts` | 有向关系转移图构造与 Personalized PageRank 图谱关联扩散 |
| `src/core/queryPlanner.ts` | 意图分类、本地语境/活跃实体锚点构造、短续写识别与可选 LLM Query 重写 |
| `src/core/rankFusion.ts` | 多通道排序融合（BM25F / 实体 / 线索 / 伏笔 / 向量 / 扩散 / PMI / PRF 的 RRF 融合） |
| `src/core/reconstruct.ts` | 候选证据重构、参与者桥接与有界伪相关反馈（PRF）扩展 |
| `src/core/temporal.ts` | 历史时点投影切片、状态槽位索引与事件时序元数据判定 |
| `src/core/epistemic.ts` | 角色认知状态评估（知情/误解/不知情/隐瞒）与视角过滤 |
| `src/core/prospective.ts` | 未决伏笔前瞻触发索引与触发条件匹配打分 |
| `src/core/mmr.ts` | 最大边际相关性（MMR）去冗余多样性筛选 |
| `src/core/hierarchy.ts` | 场景分组与章节弧/原子事件分层协调 |
| `src/core/budgetSelector.ts` | Wire 记录分组、分桶 Token 估算与依赖完整性的预算选择 |
| `src/core/memoryMode.ts` | 四档一键记忆模式（极速本地 / 智能裁判 / 深度全景 / 经典重排）检测与切换 |
| `src/core/recallDecider.ts` | 可选 LLM 列表式远期记忆决策裁判（紧凑候选池、白名单 ID 校验与伏笔触发判定） |
| `src/core/recall.ts` | 召回主编排：截断边界投影、多通道检索、图谱扩散、精排/裁判融合、结构补齐与透视快照 |
| `src/core/wireEncoder.ts` | Wire v1 序列化、依赖分组与分桶预算裁剪 |
| `src/core/chapterCompactor.ts` | 章节弧摘要生成、来源指纹追踪与单章过期状态刷新 |
| `src/core/entityDedupe.ts` | 按名称、别名重合与向量相似度扫描疑似重复实体并推荐合并目标 |
| `src/core/seasonExport.ts` | 导出面向新聊天续写的新季总览 Markdown 与 SillyTavern World Info JSON |
| `src/core/devLogger.ts` | 有界运行日志、密钥脱敏与文本/JSON 导出 |
| `src/ui/` | Preact 工作台、Canvas 2D 星图、`graph3d.ts` 轻量 3D 透视引擎、时间轴、节点详情、楼层视图、召回透视与设置页 |

## 数据模型与身份

聊天标识由账号、角色头像标识或群聊标识、宿主当前聊天 ID 组合。多账号模式下，账号身份未解析完成时暂停图谱读写，避免跨账号混用。

`FloorDelta.key` 为 `${chatId}::${floorId}::${swipeId}`（楼层从 0 开始）。同键保存替换该楼层版本，不持续追加重复副本。

| 类型 | 核心语义 |
| --- | --- |
| `EntityNode` | 人物、物品、地点、阵营或概念；含规范名、别名、摘要、起止楼层及可选向量 |
| `EventNode` | 原子事件、参与实体、来源楼层/Swipe、原话、重要度，以及可选因果备注、场景、伏笔与 MVU 差异 |
| `GraphEdge` | 有向关系、标签、来源、权重、生效起点及可选失效楼层 |
| `EvidenceSpan` | 可回查的清洗后正文片段，关联实体/事件与楼层/Swipe |
| `FloorDelta` | 节点/边/片段增量、旧状态失效、伏笔解决、可选时间标桩 `timeMark`、状态、输入指纹与 `nextTurnHooks` |
| `ChapterSummaryNode` | 只增不毁的章节弧汇总节点，记录起止楼层、摘要、净状态变化、来源指纹与过期状态 |
| `ManualGraphOverrides` | 人工补丁、删除 ID、实体合并映射、楼层时间标桩覆盖与锁定快照 |
| `ProjectedGraph` | 按当前活跃楼层与 Swipe 路径投影出的实体、事件、边、片段、时间线与楼层状态 |
| `RecallSnapshot` | 查询语境、意图、多通道诊断、种子评分、激活集合、路径、Wire、可读摘要与预算统计 |

事件模态为 `FACT`、`CLAIM`、`BELIEF`、`PLAN`；关系类型涵盖状态 `STATE`、因果/兑现/矛盾 `CAUSES` / `ENABLES` / `FULFILLS` / `CONTRADICTS`、认知关系 `KNOWS` / `UNAWARE_OF` / `MISBELIEVES` / `CONCEALS` 及 `SYNONYM`。状态边通过 `invalidAtFloor` 保留历史失效记录；伏笔状态为 `open` / `resolved` / `broken`。

## 抽取链路

1. 控制器按聊天、楼层、Swipe 串行排队处理；自动模式先等待沉降延迟，检测到 MVU 且开启等待时等待变量更新或超时。
2. 对消息执行有效标签清洗规则，提取 `cleanedProse` 与分流通道；变量差异由 MVU 快照计算。
3. 默认不单独抽取用户楼时，将 AI 楼紧邻的有效用户消息作为 `pairedUserMessage` 参与联读与指纹计算。
4. 通过 `contextSelector` 裁剪相关历史实体、事件、边与未决伏笔，结合邻近正文与 MVU 差异构造抽取输入。
5. 通过 `llmClient`（叠加 `llmGuard` 防护策略）请求副模型并解析结构化 JSON，校验引用、归一实体与时间标桩，生成 `FloorDelta` 与 `nextTurnHooks`。
6. 若激活 Embedding，为实体、事件与原文片段生成向量；写盘前复核取消信号、聊天、消息引用与 Swipe 一致性。
7. 原子提交至本地文件存储，更新 `chat_metadata.memograph` 轻锚点并刷新投影（不连锁标脏下游楼层）。

有效抽取状态为 `unextracted`、`pending`、`ok`、`stale_edit`（仅删楼移位时置 `proseHash = ''` 失效）与 `error`。旧存档遗留的 `stale_mvu` 或非删楼 `stale_edit`（`proseHash !== ''`）一律按有效 `ok` 投影与使用；非强制抽取遇到已入图有效楼层时直接跳过，修改正文或变量后按需手动重抽。

## 生命周期、投影与人工修正

控制器监听聊天切换/删除、消息编辑/删除/Swipe、消息收发与生成事件，及时清理旧注入、取消关联任务并重新投影当前路径。仅 `MESSAGE_DELETED` 会调用 `invalidateDeltasFromFloor` 失效被删楼及后续移位楼层；`MESSAGE_EDITED` 与 `MESSAGE_SWIPED` 不自动标脏本楼或下游楼层，Swipe 按 `floorId::swipeId` 天然隔离。

`isFloorDeltaValid` / `effectiveFloorDeltaStatus` 为全链路唯一有效性判定：`projectGraph`、`chapterCompactor`、`timeline`、`queryPlanner` 与 `controller` 统一仅将 `proseHash === ''`（删楼移位）或 `error`/`pending` 视为无效，不因 MVU 滑动清理或正文编辑自动标脏或屏蔽已入图楼层。

人工编辑、实体合并、删除、锁定快照与楼层时间标桩覆盖均叠加在投影之上。时间标桩按活跃路径重放为相对天数、时段与跳转阶段；锁定快照受来源楼层与 Swipe 路径约束，不会绕过删楼或切换分支。

## MVU 读取与时序

快照优先读取 `Mvu.getMvuData({ type: 'message', message_id })`，为空时回退楼层 `variables`（数组按当前 Swipe 选取）；存在 `stat_data` 时取其中对象。空对象、非法结构或异常均标为无效并告警。

观察器监听变量更新/初始化事件，结合有界延迟复扫与聊天/消息/Swipe/代数隔离，为自动模式下新楼抽取提供 MVU 写入等待（`autoWaitMvu`），不对已入图历史楼层因变量变化标脏或触发自动重抽。

## 截断与生成拦截

`computeTruncationPlan` 按生成类型（正常、Swipe、重生成、继续）与消息角色计算发送窗、连续桥、远期截断区与隐藏楼层。

- **正则模式**：维护固定 ID `memograph-managed-truncate-regex` 的 Prompt-only 正则；停用时禁用，卸载时移除。
- **拦截器模式**：按消息映射过滤请求副本；映射不一致或收到原始聊天数组时拒绝修改。

生成拦截开始先清空旧扩展 Prompt，等待初始化并复核聊天、身份、设置与召回版本；任意环节异常时清空记忆注入，避免残留脏上下文。

## 召回链路

1. 按截断计划构建历史投影，避免重复注入活跃发送窗已有事件；保留的第 0 楼仅提供实体名录。
2. `queryPlanner` 分类意图并从近期 Delta、活跃实体与 `nextTurnHooks` 构造本地查询与锚点（自动处理短续写指令）；开启 Query 重写且存在远期区时调用副模型扩展子查询与目标实体/伏笔。
3. 命中或构建 `retrievalIndex` 内存索引，运行本地多通道检索（`bm25f`、实体、线索、前瞻伏笔 `prospective`、可选 Embedding 向量、共现 PMI `associativeIndex` 与有界 PRF `reconstruct`），经 `rankFusion`（RRF）融合。
4. 基于 `relationGraph` 运行有向图谱扩散（`ppr`），结合 `temporal` 时序槽位与 `epistemic` 认知视角过滤，并通过 `mmr` 去冗余与 `hierarchy` 协调章节弧和原子事件。
5. 连续桥按楼序覆盖截断线附近事件；远期候选在保护活跃人物状态、认知关系与开放伏笔后，可选经独立 `/rerank` 精排或 `recallDecider`（Decision 裁判）做白名单 ID 精选与伏笔触发判定（支持仅保留连续桥而跳过远期）。
6. 经 `budgetSelector` 与 `wireEncoder` 编码为 Wire v1（`@ENT`、`@ARCS`、`@BRIDGE`、`@STATE_EVO`、`@RECALLED_CHAIN`、`@EPISTEMIC`、`@OPEN_LOOPS`、`@VERBATIM`），结合本地估算与宿主 Token 计数严控预算，最后持久化召回快照。

没有截断历史时返回空 Wire；只有连续桥时跳过 Query 重写、Rerank 与 Decision。

## 持久化、缓存与导入导出

记忆数据通过 `StFileTransport` 调用 SillyTavern `/api/files/upload`、`/user/files/<name>` 与 `/api/files/delete`，持久化保存在宿主 `data/<账号>/user/files/`：

| 文件命名 | 内容与机制 |
| --- | --- |
| `mg_<chatHash>_manifest.json` | 每聊天单一入口清单（v2），记录 `revision`、`metaFile`、各 `deltaChunks` 与 `vectorChunks` 映射；写完新分片后覆盖 `manifest` 实现原子提交，再清理旧分片 |
| `mg_<chatHash>_meta_r<rev>_<nonce>.json` | 人工修正 `overrides`、章节弧列表（不含向量）及最新 3 条召回快照（单条评分 ≤ 60） |
| `mg_<chatHash>_d<bucket>_r<rev>_<nonce>.json` | 按每 100 楼（`DELTA_BUCKET_SIZE = 100`）分桶的轻量 `FloorDelta` 文本分片 |
| `mg_<chatHash>_v<bucket>_r<rev>_<nonce>.bin` | 按每 50 楼（`VECTOR_BUCKET_SIZE = 50`）与章节桶（`ch`）分桶的 `MGV2` 二进制 Float32 向量分片 |

- **只读分片缓存**：浏览器 IndexedDB `memograph-chunk-cache-v1` 仅缓存不可变的带版本号分片文件；`manifest` 始终直读服务端（`no-store`）以保证跨浏览器与多标签一致性。
- **旧版自动迁移与清理**：首次打开尚未建立本地 `manifest` 的旧聊天时，自动从旧浏览器 IndexedDB `memograph-v1` 无损迁移 Delta、章节、修正、快照与向量至本地文件。调用 `clearLegacyBrowserStorage()` 会先将当前账号其余未打开的旧聊天全部迁移到本地文件，确认成功后再删除当前账号旧记录并清空只读分片缓存，绝不误删其他账号数据。
- **宿主设置与锚点**：插件配置与渠道密钥保存在宿主扩展设置；`chat_metadata.memograph` 仅记录版本、聊天标识、最近抽取楼层与时间锚点。
- **备份与继承包**：`GraphExportBundle` v1 导出当前聊天 Delta、章节弧与人工修正（默认不含向量，可选含向量完整版；不含渠道设置与召回快照），导入时校验并整体替换目标聊天数据且清空其召回快照；`seasonExport` 另支持导出新季总览 Markdown 与 World Info JSON。

## 界面与验证

- `mount.tsx` 在魔法棒菜单挂载 `MemoGraph`（`Atlas` 徽章）入口，并在输入区挂载适配 Quick Reply 布局的 4 个快捷按钮（`extract`、`reextract`、`atlas`、`xray`）。
- 星图基于 Canvas 2D 与 d3-force，内置无额外依赖的 `graph3d.ts` 3D 透视引擎（支持 2.5D 时间地层与自由星云模式），超过 250 节点自动切换聚焦模式。
- 验证命令：`npm run typecheck`、`npm test`、`npm run build`（`npm run dev` 为监听构建）。测试覆盖标签清洗、模型协议、防护模板、本地文件存储与迁移、投影、截断、MVU、多通道召回、Decision 裁判、章节压缩、去重、3D 投影、记忆模式与快捷按钮。
