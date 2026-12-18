# ChronoWeave Next 架构与核心不变量

本文档描述清单版本 **1.0.0-alpha.0**（ChronoWeave Next）的现行架构、数据边界与并发/隔离不变量。功能概览见 [README](../README.md)，跨插件接口见 [开放 API v2 文档](open-api.md)，完整类型以 [`src/types/`](../src/types/) 为准。

## 运行边界与诚实披露

1. **纯前端 SillyTavern 扩展**：通过 `manifest.json`（`loading_order: 15`）加载 `dist/index.js` 与 `dist/style.css`，无独立服务端组件。模型请求由浏览器直连或经宿主 Connection Manager 发起；结构化数据通过宿主 `/api/files/*` 持久化在 `data/<账号>/user/files/`（独立 `cw1_*` 命名空间），IndexedDB（`chronoweave-chunk-cache-v1`）仅保存可随时重建的不可变分片只读缓存。
2. **绝不篡改原聊天正文与旧版残留**：生成拦截只操作宿主传入的请求副本 `chatCopy` 与三路独立扩展 Prompt 槽位；MVU 仅作只读输入。对旧版 MemoGraph 的 `mg_*` 数据与 `memograph-managed-truncate-regex` 严格只读检测，绝不自动迁移、删除或修改。
3. **跨设备与同页边界**：本地文件存储通过同域内存锁表 + `navigator.locks` 保障单机多标签页串行原子提交，但不具备分布式多设备强一致数据库锁；同页第三方扩展与 ChronoWeave 共享同一浏览器 JS 内存空间，Open API v2 门面用于防止误用与默认全知泄露，不构成操作系统级进程沙箱。
4. **场内软隔离 vs 物理隔离**：`scene_partitioned` 默认采用单次主模型结构化正向分仓（场外硬隔离、场内高质量软隔离）；需要场内物理隔离时可显式开启 `dualPassIsolatedGeneration`（分角色独立生成，仅向公共叙事合成器传递公开外部言行）。

## 模块分层

### 1. 六原语认知核心（`src/core/cognitive/`）

| 模块 | 职责 |
| --- | --- |
| `spanSplitter.ts` | 本地零 Token 切段与显式认知标签解析（`<private>`、`<inner_thought>`、`<offstage>` 等），输出带精确原文偏移的 `CognitiveSpan` 与诊断 |
| `predicateRegistry.ts` | 受控谓词注册表（单值/多值基数、`supersedesOnChange`、同位冲突检测） |
| `commitCompiler.ts` | 确定性三段提交编译器：完整性校验、楼内 `sequence` 顺序写入、单值状态槽自动取代、观察→信念 AGM 修订、证据驱动的有界二阶心智 `Assertion(meta)` |
| `worldModel.ts` | `projectWorld` / `projectWorldAsOf` / `projectActorView` / `compareWorldVsActorBeliefs`；支持分支回放、合并实体、锁定与悬空锁定（`danglingPins`）、失忆截断（`amnesiaCutoffs`）与隐私擦除预处理 |
| `deletion.ts` / `manualRevision.ts` | 跨重抽/移位稳定删除指纹匹配，以及全部人工操作（编辑、删除、合并、锁定/解除悬空锁定、剧情失忆、时间标桩）的单一修订生成器 |
| `bridge.ts` | 将 `WorldSnapshot` 投影为兼容前端与检索的 `ProjectedGraph` 视图 |

### 2. 防全知、检索、巩固与哨兵核心（`src/core/`）

| 模块 | 职责 |
| --- | --- |
| `epistemicPolicy.ts` / `epistemic.ts` | 权限先行裁决（`resolveAccessPolicy`，仅认宿主发言者与策略，禁文本提权）与角色受限视角过滤（`filterByPerspective`） |
| `chatCopyMasker.ts` / `dualPassGenerator.ts` | 近楼层 `chatCopy` 脱敏（保留公开对白、剥离显式块/未见证片段/已擦除楼层，按实际送达 `SpanId` 去重）与可选分角色独立生成 |
| `covenantEngine.ts` / `cognitiveStage.ts` / `narrativePacing.ts` | 五段式活态默契分支投影与统一受众可见历史重放（含 `observed_signal` 与 `originatorAwareness`）、正向分仓认知舞台编译（零粉红大象），以及严格接口隔离的纯本地单步叙事节拍编排（`narrativePacing.ts`，仅接收白名单 `NarrativeView`，默认关闭，零新增请求/存储） |
| `sentinel.ts` / `continuityAuditor.ts` | 三级顺序哨兵：Tier 1A 预建受限索引毫秒快检、Tier 1B 抽取后楼内顺序审计（缺席/过时状态/身份/默契/本地向量语义改写）、可选 Tier 2 副模型语义裁判与正向锚点生成 |
| `retrievalIndex.ts` / `recall.ts` / `memoryMode.ts` / `rankFusion.ts` / `wireEncoder.ts` | 稳定缓存授权索引、范围化向量门禁、三档透明检索策略（`local_only` / `hybrid_recall` / `semantic_curated`）、按需关系感知 PPR 与边际收益预算 Wire 编码 |
| `l2Consolidator.ts` / `chapterCompactor.ts` / `forgetting.ts` | L2 视角安全言行风格实例与关系轨迹巩固、L3 场景/时间/承诺/转折驱动的自然章节切分与 `sourceAssertionIds` 精准失效、五类显式遗忘语义收口 |
| `simulationPlanner.ts` / `simulationLedger.ts` / `simulationRunner.ts` / `simulationInjector.ts` / `tensionEngine.ts` | 隔离式 World Pulse：按角色/同权合批规划、客观世界规则可行性校验、完整传播状态机与外部可感知迷雾注入 |
| `seasonExport.ts` | 三档认知安全导出（`public` / `actor` / `director`），导演全知 World Info 强制全条目 `disable: true, constant: false` |

### 3. 模块化存储层（`src/core/storage/`）

| 模块 | 职责 |
| --- | --- |
| `fileTransport.ts` / `manifestStore.ts` | ST `/api/files/*` 传输层与 `cw1_*` Manifest v3 单一解析/校验器 |
| `revisionRepository.ts` / `snapshotRepository.ts` / `derivedIndexStore.ts` | 修订账本、Delta/推演/默契快照、以及带范围元数据与指纹的 `CWV1` v1 向量/章节存储 |
| `commitCoordinator.ts` / `privacyErase.ts` / `bundleCodec.ts` / `index.ts` | 单端串行 + `navigator.locks` 跨标签页互斥、先写分片后提交清单与孤儿回收、共享证据隐私擦除、`GraphExportBundle` v2 严格编解码 |

### 4. 单一快照事务运行时（`src/runtime/`）

`controller.ts` 作为极薄协调壳，装配 10 个按事务边界拆分的内部服务（`src/runtime/services/`）与对外只读门面（`src/runtime/openApi.ts`）：

- `RuntimeSession`：状态存储、修订号、分支签名、日志与宿主事件引用；
- `SettingsService`：设置归一化、渠道管理、标签同步与旧版正则只读冲突检测；
- `SnapshotService`：加载与刷新一致只读 `WorldSnapshot` / `ProjectedGraph` / 默契 / 推演，提供 `inspectActorPerspective` 与 `openApiReader`；
- `ExtractionService`：楼层抽取队列、MVU 等待、三段提交与删 Swipe / 删楼同步清理；
- `ConsolidationService`：异步 L2 闲时巩固、场景驱动 L3 自动章节压缩与 World Pulse 后台调度；
- `RevisionService`：人工覆盖、默契动作、告警裁决（含 `marked_guess` 闭环）、`record_actor_amnesia`、`unpin_dangling` 与多 Swipe 差分；
- `TurnAssembler`：权限先行、近楼层 `chatCopy` 脱敏、`previewNearFloorMasking` 与统一轮次上下文装配；
- `RetrievalService`：双通道（正式生成 / 预览）召回、本地缓存复用与预算收缩；
- `GenerationInterceptor`：单一一致快照生成拦截、三槽位注入（世界 / 舞台 / 记忆）、可选 Dual-Pass 生成与严格模式 `abort(true)` Fail-Closed；
- `SentinelService`：Tier 1A 预建索引与生成后快检、Tier 1B/Tier 2 调度及一次性 `RerollIntent` 生命周期管理。

### 5. 三域工作台 UI（`src/ui/`）

- 壳体（`WorkbenchShell`）：三域导航与旧版正则只读冲突横幅；
- 记忆域：2D/3D 星图（`GraphCanvas`）、节点详情（`NodeInspector`，实体 `kind` 只读）、楼层与截断（`ChronicleView`，含近楼层脱敏对比预览与章节弧视角/边界徽标）、召回透视（`RecallXRayView`，含角色主观视野透视器）、记忆规则与治理（`GovernanceSection`，含悬空锁定清理）；
- 推演域：世界沙盘、默契与舞台（含 Tier 1A / 1B / 2 状态与定向重 Roll）、人物势力、因果事件与策略面板（三级哨兵独立配置）；
- 通用域：模型渠道、防护兼容、存储备份（含三档认知安全新季/World Info 导出与本地分片缓存清理）与开发日志。

## 核心架构不变量

1. **反事实不干扰**：替换任何场外或未见证秘密，未获授权角色的 `TurnInput`、脱敏近楼层、受限时间线、受限默契重放、召回排序、L2 风格实例/关系轨迹、L3 视角章节、舞台 Prompt、可选单步节拍与 `forPlayer().cognition.getActionHints()` 均保持字节级一致。
2. **楼内因果顺序**：同楼先越权后告知必报；先公开告知后复述放行；同楼状态连续变迁按 `sequence` 仅保留后值，历史切面精确重放。
3. **单一一致快照**：同一次生成中的世界通道、舞台通道、记忆通道与近楼层脱敏共享同一 `WorldSnapshot`、同一 `AccessPolicy` 与同一 `asOfFloor`，消除跨模块版本错位。
4. **严格 Fail-Closed**：受限模式下出现未解析发言者或楼层映射歧义时，直接调用宿主 `abort(true)` 终止本次生成，绝不在收尾阶段恢复被遮蔽的正文或旧秘密。
5. **隐私擦除与失忆隔离**：`privacy_erase` 同步清除正文、片段、派生引文、历史切面、近楼层副本、L2 实例、L3 章节与导出；`amnesia` 仅收缩目标角色信念，不损伤客观世界事实与其他角色记忆。

## 验证命令

```bash
npm run typecheck
npm test
npm run build
```
