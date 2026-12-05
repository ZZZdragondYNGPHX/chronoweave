# MemoGraph 架构与接口设计规格书

> 本文档为 SillyTavern 纯前端高保真网状记忆插件 **MemoGraph** 的架构总纲与模块接口契约，承接 [README.md](../README.md) 的需求定义并落地全部实现约束。

---

## 1. 设计目标与第一性原则

1. **信息保真度优先（AI-Native 解码导向）**：记忆表示不以“人类读着顺滑”为优化目标，而以“正文 LLM 在只看最近少数楼层时，能够高保真复现被手动截断楼层的事实细节、因果链、人物心智差（谁知道/谁不知道/谁误解）与关键原话”为核心指标。
2. **纯前端零后端部署**：作为标准 SillyTavern 第三方 UI 扩展运行，全部图谱存储、增量投影、词法/向量/图多跳召回与可视化均在浏览器端完成（IndexedDB + `chat_metadata` 轻锚点）。
3. **非破坏性与幂等可回滚**：绝不篡改或删除用户的原始聊天记录；以 `(chatId, floorId, swipeId)` 为粒度的 Event-Sourced 增量账本保证 Swipe、编辑、删楼、分支切换与 MVU 多次重试/补变量的绝对幂等，不产生重复节点或脏边。
4. **宿主无缝共生与顶级暖手稿审美**：通过 SillyTavern 魔法棒菜单（`#extensionsMenu`）进入独立 CSS 隔离的**暖色调手稿（Warm Archival Manuscript）**工作台，通过 Slash Commands 与 Quick Reply 按钮实现低侵入异步交互。

---

## 2. 系统总体架构与目录契约

```text
memograph/
├── manifest.json                 # SillyTavern 扩展清单（入口 dist/index.js + dist/style.css）
├── package.json                  # TypeScript + Vite + Preact + d3-force + Vitest
├── tsconfig.json
├── vite.config.ts                # 输出 ES Module 单包 dist/index.js & dist/style.css
├── docs/
│   └── architecture.md           # 本文档
├── src/
│   ├── index.ts                  # SillyTavern 扩展生命周期入口、魔法棒挂载、事件绑定、Interceptor 暴露
│   ├── types/
│   │   ├── graph.ts              # 节点、边、原文锚点、FloorDelta、ProjectedGraph 契约
│   │   ├── settings.ts           # API 预设(10项)、Embedding 预设、标签清洗规则、截断与预算配置
│   │   └── recall.ts             # 召回请求、评分路径、X 光透视快照、Wire Format 产物
│   ├── core/
│   │   ├── tagCleaner.ts         # 非严格 XML 容错标签清洗 + 自定义保险规则引擎 + 预览输出
│   │   ├── hash.ts               # 稳定输入指纹（清洗正文 + MVU 快照哈希）
│   │   ├── storage.ts            # IndexedDB 持久化 + chat_metadata 轻锚点 + JSON 导入导出
│   │   ├── ledger.ts             # Event-Sourced Delta 账本与当前对话路径图谱投影器
│   │   ├── llmClient.ts          # 独立副 API 多协议客户端（10项参数/SSE流式/超时/排除参数/CORS兜底）+ Embedding 客户端
│   │   ├── extractor.ts          # 抽取 Prompt 构建、副模型调用、JSON 容错修复、Delta 生成与向量化
│   │   ├── bm25.ts               # 中英文混合词法 BM25 + 实体别名精确匹配器
│   │   ├── ppr.ts                # 异构图稀疏矩阵 Personalized PageRank 多跳扩散引擎
│   │   ├── recall.ts             # 双通道三路混合召回（截断线连续桥 + BM25/Embedding/PPR + 原句锚点）
│   │   └── wireEncoder.ts        # MemoGraph Wire Format v1 高密度编码器 + Token 预算动态分桶器
│   ├── st/
│   │   ├── hostBridge.ts         # SillyTavern 上下文安全访问层（getContext/events/setExtensionPrompt/saveMetadata）
│   │   ├── mvuObserver.ts        # MVU 变量读取、Diff 计算、空回/异常校验与指纹变更状态机
│   │   ├── truncator.ts          # 截断控制器：受管 Prompt-Only 正则同步 + Interceptor 无空壳裁剪
│   │   └── commands.ts           # Slash Commands 注册与 Quick Reply 按钮组一键同步
│   └── ui/
│       ├── theme.css             # 暖色调手稿 Design System（日间羊皮手稿 / 深夜书房暖墨，#memograph-root 隔离）
│       ├── mount.tsx             # 宿主魔法棒入口、非阻塞 Toast 状态胶囊与模态工作台挂载器
│       ├── App.tsx               # 四视图沉浸式手稿工作台主框架
│       ├── components/
│       │   ├── GraphCanvas.tsx   # 高 DPI Canvas 2D + d3-force 60fps 神经手稿星图引擎（聚光灯/时间轴/X光）
│       │   ├── TimeScrubber.tsx  # 古典刻度楼层时间轴滑块（远期 | 截断桥 | 活跃窗）
│       │   ├── NodeInspector.tsx # 右侧滑出档案检查与纠错抽屉（原句回跳/编辑/实体合并/锁定/删除）
│       │   ├── ChronicleView.tsx # 楼层与截断控制台（抽取状态/MVU脏标记/单楼与批量重抽）
│       │   ├── RecallXRayView.tsx# 召回 X 光透视（激活路径 + AI 压缩编码 + 人话对照 + Token 分布）
│       │   └── SettingsView.tsx  # 预设库(10项+Embedding)、自定义标签清洗保险+实时沙盒、截断与预算、QR同步
└── tests/                        # Vitest 单元测试与高保真截断复现评测套件
```

---

## 3. 核心数据契约

### 3.1 异构网状图谱与 Event-Sourced 账本（`src/types/graph.ts`）

```ts
export type EntityKind = 'character' | 'item' | 'location' | 'faction' | 'concept';
export type EventModality = 'FACT' | 'CLAIM' | 'BELIEF' | 'PLAN';
export type EdgeKind =
  | 'STATE'        // 位置/归属/关系/状态，带 validFromFloor / invalidAtFloor
  | 'CAUSES'       // 因果
  | 'ENABLES'      // 前提/促成
  | 'FULFILLS'     // 兑现/回收伏笔
  | 'CONTRADICTS'  // 矛盾/证伪
  | 'KNOWS'        // 心智：明确知情
  | 'UNAWARE_OF'   // 心智：不知情（信息差）
  | 'MISBELIEVES'  // 心智：错误认知/被蒙蔽
  | 'CONCEALS'     // 心智：刻意隐瞒
  | 'SYNONYM';     // 实体近义/共指桥接

export interface SourceAnchor {
  floorId: number;
  swipeId: number;
  charStart?: number;
  charEnd?: number;
}

export interface EntityNode {
  id: string;                 // 稳定短 ID，如 "E1"
  name: string;               // 规范名
  kind: EntityKind;
  aliases: string[];          // 别名归一列表
  summary: string;            // 极简核心特征
  firstFloor: number;
  lastFloor: number;
  locked?: boolean;           // 用户在检查器手动锁定后不被重抽覆写
  embedding?: number[];       // Float32 序列化存储
}

export interface OpenLoopInfo {
  id: string;
  description: string;
  triggerCondition: string;
  status: 'open' | 'resolved' | 'broken';
  resolvedAtFloor?: number;
}

export interface EventNode {
  id: string;                 // 如 "EV_04_a"
  floorId: number;
  swipeId: number;
  modality: EventModality;
  actorIds: string[];
  targetIds: string[];
  atom: string;               // 指代消解后的高密度原子陈述
  causalNotes?: string;       // 动机/条件/结果
  sceneTag?: string;          // 地点/场景短标记
  verbatimQuotes: string[];   // 1~2 句最不可改写的精确原话或特殊措辞
  openLoop?: OpenLoopInfo;
  mvuDiffNotes?: string[];    // 若该楼存在 MVU Diff，记录关联状态变动语义
  mvuDiscrepancy?: string;    // 正文与 MVU 冲突标注（只标不改变量）
  salience: number;           // 0..1 重要度（供预算裁剪与排序）
  locked?: boolean;
  embedding?: number[];
}

export interface GraphEdge {
  id: string;
  kind: EdgeKind;
  fromId: string;             // Entity ID 或 Event ID
  toId: string;               // Entity ID 或 Event ID
  label: string;              // 紧凑语义标签，如 "loc=书房抽屉" 或 "误以为仍在林处"
  detail?: string;
  validFromFloor: number;
  invalidAtFloor?: number;    // 仅 STATE / BELIEF 演化失效时填写，永不物理删除
  sourceFloor: number;
  sourceSwipeId: number;
  weight: number;             // 供 PPR 扩散权重使用，默认 1.0
  locked?: boolean;
}

export interface EvidenceSpan {
  id: string;                 // 如 "SP_04_0"
  floorId: number;
  swipeId: number;
  role: 'user' | 'assistant';
  speaker: string;
  text: string;               // 清洗后的纯净正文微片段（约 120~260 字）
  entityIds: string[];
  eventIds: string[];
  embedding?: number[];
}

/** 绑定到单个 (chatId, floorId, swipeId) 的幂等增量补丁 */
export interface FloorDelta {
  key: string;                // `${chatId}::${floorId}::${swipeId}`
  chatId: string;
  floorId: number;
  swipeId: number;
  inputHash: string;          // hash(cleanedProse + canonicalMvuSnapshot)
  proseHash: string;
  mvuHash: string;
  extractedAt: number;
  status: 'ok' | 'stale_mvu' | 'stale_edit' | 'error' | 'pending';
  errorMessage?: string;
  upsertEntities: EntityNode[];
  upsertEvents: EventNode[];
  upsertEdges: GraphEdge[];
  invalidateEdgeIds: Array<{ edgeId: string; invalidAtFloor: number }>;
  resolveLoopIds: Array<{ eventId: string; status: 'resolved' | 'broken'; resolvedAtFloor: number }>;
  evidenceSpans: EvidenceSpan[];
}

/** 由当前对话路径上活跃 FloorDelta 投影出的内存图视图 */
export interface ProjectedGraph {
  chatId: string;
  activeFloorSwipes: Array<{ floorId: number; swipeId: number }>;
  entities: Map<string, EntityNode>;
  events: Map<string, EventNode>;
  edges: Map<string, GraphEdge>;
  spans: Map<string, EvidenceSpan>;
  floorDeltaStatus: Map<number, FloorDelta['status']>;
  manualOverrides: ManualGraphOverrides; // 用户在档案抽屉里的手工纠错/合并/锁定记录
}
```

### 3.2 预设库与插件配置契约（`src/types/settings.ts`）

#### 独立副 API 预设（严格覆盖用户指定的全部 10 项参数）
```ts
export type ThinkingEffort =
  | 'auto'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max';

export type ApiProtocol = 'openai' | 'gemini' | 'anthropic' | 'st_profile';

export interface LlmApiPreset {
  id: string;
  name: string;               // 1. 渠道名
  protocol: ApiProtocol;      // 请求协议（含 st_profile 作为纯前端 CORS 兜底通道）
  stProfileId?: string;       // 当 protocol === 'st_profile' 时绑定的 ST Connection Profile
  baseUrl: string;            // 2. API 地址
  apiKey: string;             // 3. API 密钥
  model: string;              // 4. 模型（配合 UI 一键拉取 /models）
  temperature: number | null; // 5. 温度（null 表示不传）
  maxTokens: number;          // 6. 最大 token
  timeoutSec: number;         // 7. 超时(s)
  thinkingEffort: ThinkingEffort; // 8. 思考强度
  stream: boolean;            // 9. 流式传输开关
  excludedParams: string;     // 10. 排除参数（逗号分隔，如 "temperature, top_p, reasoning_effort"）
}

export interface EmbeddingApiPreset {
  id: string;
  name: string;               // 渠道名
  baseUrl: string;            // API 地址
  apiKey: string;             // API 密钥
  model: string;              // 模型（含拉取选项）
  timeoutSec: number;         // 超时(s)
  excludedParams: string;     // 排除参数（逗号分隔）
  dimensions?: number | null; // 可选维度覆盖
}
```

#### 标签清洗与自定义保险规则
```ts
export type TagAction = 'drop_block' | 'unwrap_keep' | 'extract_channel';

export interface TagCleanRule {
  id: string;
  name: string;
  enabled: boolean;
  builtIn?: boolean;
  mode: 'tag_name' | 'custom_regex'; // 支持快捷标签名 & 自定义正则保险规则
  tagName?: string;                  // mode === 'tag_name' 时生效（自动容错大小写/属性/未闭合）
  pattern?: string;                  // mode === 'custom_regex' 时的正则源码
  flags?: string;                    // 默认 'gis'
  action: TagAction;
  channelName?: string;              // action === 'extract_channel' 时的通道名，如 'mvu' | 'status'
  replaceWith?: string;              // custom_regex 自定义替换文本（默认 ''）
  order: number;
}
```

#### 截断、预算、MVU 与触发配置
```ts
export type TruncationMode = 'regex' | 'interceptor' | 'disabled';
export type TriggerMode = 'manual_qr' | 'auto_async';

export interface MemoGraphSettings {
  enabled: boolean;
  theme: 'warm_parchment' | 'night_study';

  // 预设库与职责绑定
  llmPresets: LlmApiPreset[];
  embeddingPresets: EmbeddingApiPreset[];
  activeExtractPresetId: string | null;
  activeEmbeddingPresetId: string | null;
  activeRerankPresetId: string | null;   // 可选轻量召回精排预设

  // 标签清洗与自定义保险
  tagRules: TagCleanRule[];              // 全局默认规则
  characterRuleOverrides: Record<string, TagCleanRule[]>; // 角色卡级覆盖

  // 截断与预算
  truncation: {
    mode: TruncationMode;                // 默认 'regex'（远楼层隐藏不发送正则）
    keepRecentFloors: number;            // 最小深度 X（保留最近 X 条消息）
    alwaysKeepFloor0: boolean;           // 开关：始终保留第 0 楼开场白
    includeFloor0InGraph: boolean;       // 开关：第 0 楼开场白纳入图谱初始化
    managedRegexId: string;              // 受管 ST Regex 脚手架固定 ID
  };

  budget: {
    totalTokens: number;                 // 手动设置的记忆上下文总预算（默认 3200）
    bridgeRatio: number;                 // 截断线连续桥占比（默认 0.35）
    graphRatio: number;                  // 远期多跳联想子图占比（默认 0.45）
    quoteRatio: number;                  // 关键原句锚点占比（默认 0.20）
    bridgeMaxFloors: number;             // 连续桥最多回溯几层已截断楼层（默认 10）
    injectPosition: 'in_chat' | 'before_prompt' | 'after_prompt';
    injectDepth: number;                 // in_chat 注入深度（默认 1 或 2）
    injectRole: 'system' | 'user' | 'assistant';
  };

  // 触发与 MVU 策略
  trigger: {
    mode: TriggerMode;                   // 默认 'manual_qr'（QR 手动异步）
    autoWaitMvu: boolean;                // 自动模式下是否等待 MVU 完成
    mvuWaitTimeoutMs: number;            // 默认 8000ms
    mvuChangeAction: 'mark_stale' | 'debounce_auto'; // MVU 重试/补变量后的处理策略
    mvuDebounceSec: number;              // 防抖等待秒数（默认 8s）
    extractUserFloors: boolean;          // 是否抽取用户楼层或按轮次合并（默认同楼层配对读取）
  };
}
```

---

## 4. 关键子系统设计细则

### 4.1 容错标签清洗器（`src/core/tagCleaner.ts`）
- **绝不假设规范 XML**：对 `mode: 'tag_name'` 的规则，先按完整成对标签 `<tag\b[^>]*>[\s\S]*?<\/tag>`（支持同名嵌套由内向外剥离）处理；对于流式中断导致的**未闭合标签**（如 `<think>...` 一直到文末），`drop_block` 安全截断未闭合块，`unwrap_keep` 仅剥离起止标签本身保留正文。
- **自定义保险规则**：按 `order` 顺序执行 `custom_regex`（编译前用 `try/catch` 校验语法防止非法正则炸毁流程，单条规则加执行守卫）；任何自定义规则都不会修改原 `chat[i].mes`，仅产出 `{ cleanedProse, channels, removedSpans, appliedRuleIds }`，并直接驱动配置页的**实时清洗预览沙盒**。

### 4.2 独立副 API 客户端（`src/core/llmClient.ts`）
- **思考强度映射**：
  - `auto`：不注入强推理覆盖字段，尊重模型默认行为；
  - `openai` 协议：`minimal/low/medium/high/xhigh/max` 映射为 `reasoning_effort`（其中 `xhigh`/`max` 按兼容层透传或映射到 `high`/厂商扩展字段）；
  - `gemini` 协议：映射为 `generationConfig.thinkingConfig.thinkingBudget` / `thinkingLevel`；
  - `anthropic` 协议：映射为 `thinking: { type: 'enabled', budget_tokens }`。
- **排除参数（逗号分隔）**：解析 `excludedParams.split(',').map(s => s.trim()).filter(Boolean)`，在最终序列化请求 JSON 前递归/顶层删除对应键（如排除 `temperature`、`reasoning_effort`、`thinking`、`max_tokens`），彻底兼容各类中转站和推理模型限制。
- **流式传输开关**：`stream: true` 时走 `ReadableStream` SSE 逐块拼装内容（并自动过滤副模型自身的 `reasoning_content` 思维链字段，只保留最终结构化输出），避免长 JSON 抽取触发反代网关 524 超时；`AbortController` 严格执行 `timeoutSec`。
- **模型拉取**：一键请求 `GET {baseUrl}/models`（带 Bearer Token / Gemini Key），返回排序后的模型 ID 列表供下拉挑选。

### 4.3 截断控制器（`src/st/truncator.ts`）
- **受管 Prompt-Only 正则模式（默认，替代 `/cut`）**：
  插件维护一条带固定 `id: 'memograph-managed-truncate-regex'` 的 SillyTavern Regex 脚本：
  - `scriptName`: `"[MemoGraph] 远楼层隐藏不发送截断"`
  - `placement`: `[1, 2]`（作用于用户输入与 AI 输出）
  - `promptOnly`: `true`、`markdownOnly`: `false`（仅格式提示词开启，仅格式显示关闭）
  - `findRegex`: `"/.*/s"`、`replaceString`: `""`
  - `minDepth`: `X`（0-indexed，最新消息深度为 `0`，因此 `minDepth = X` 精确保留最近 `X` 条消息）
  - `maxDepth`: 当开启 `alwaysKeepFloor0` 且 `visibleChatLength - 1 >= X` 时，发送前在 `generate_interceptor` 中自动动态更新为 `visibleChatLength - 2`，精准放过第 0 楼开场白；关闭开关时置为 `null`。
  - 禁用插件或切换为 `disabled` / `interceptor` 模式时，自动把该受管正则设为 `disabled: true`。
- **Interceptor 无空壳裁剪模式（可选）**：
  在 `generate_interceptor(chat)` 中直接对传入的本次发送副本 `chat` 进行切片（保留最近 `X` 条非隐藏消息，若开启 `alwaysKeepFloor0` 则保留 `chat[0]`），不留任何空消息占位，完全不触碰磁盘原始 `chat`。
- **截断集合统一判定**：无论用户使用受管正则、Interceptor 还是手动 `/hide`（`is_system: true`），召回引擎都能精确计算出 `sentFloorIds` 与 `truncatedFloorIds`，**只从 `truncatedFloorIds` 召回，绝不与当前发送窗口重复**。

### 4.4 双通道三路混合召回与预算动态分桶（`src/core/recall.ts` & `wireEncoder.ts`）
1. **通道 A · 截断线连续桥**：按时间正序取紧贴发送窗口外侧的最近 `bridgeMaxFloors` 个已截断楼层，在 `bridgeBudget` 内按顺序装填事件原子、关键状态变动与最关键原句，确保刚截断的几轮内容可近乎无损复现。
2. **通道 B · 远期三路混合检索（BM25 + Embedding + 异构图 PPR）**：
   - **Lexical 分数 $S_{\text{lex}}$**：基于中英文混合分词（中文单双字 ngram + 英文词干）的 BM25 + 实体规范名/别名精确命中加权；
   - **Dense 分数 $S_{\text{vec}}$**：通过独立 Embedding 预设求当前查询向量，计算与远期 Entity / Event / EvidenceSpan 向量的余弦相似度（未配置 Embedding 时平滑退化为纯 $S_{\text{lex}}$）；
   - **种子重启向量 $r$**：融合 $\alpha S_{\text{vec}} + (1-\alpha) S_{\text{lex}}$（默认 $\alpha=0.65$），按节点类型配平（Entity / Event / EvidenceSpan），防止单一节点类型垄断；
   - **异构图 Personalized PageRank**：在带权有向/双向邻接表上执行 18 次阻尼系数 $d=0.85$ 的幂迭代 $\pi^{(t+1)} = (1-d)\,r + d\,P^\top \pi^{(t)}$，同时沿因果边、状态演化边（含历史失效边）、心智认知差边把二跳/三跳远期节点拉出；
   - **认识论自动补齐**：凡入选的关键 Event，其关联的 `UNAWARE_OF / MISBELIEVES / CONCEALS` 认知差边与 `STATE` 演化前驱链自动随同入包，防止正文 AI 犯“全知 bug”。
3. **通道 C · 关键原句锚点**：按最终激活分从命中的 Event `verbatimQuotes` 与高分 `EvidenceSpan` 中筛选原句，填满 `quoteBudget`；任何通道未用完的余量按 `Graph -> Bridge -> Quote` 顺序回收利用，最大化预算利用率。
4. **AI-Native Wire Format v1 输出**：按 `@ENT`、`@BRIDGE`、`@STATE_EVO`、`@RECALLED_CHAIN`、`@EPISTEMIC`、`@OPEN_LOOPS`、`@VERBATIM` 紧凑结构打包，经 `setExtensionPrompt` 注入；同步保存一份 `RecallSnapshot` 供前端 **召回 X 光透视** 实时查看。

---

## 5. 暖色调手稿交互式图谱浏览器（Warm Archival Manuscript UI/UX）

- **入口与非阻塞交互**：
  - 魔法棒菜单 `#extensionsMenu` 注入 `MemoGraph 记忆手稿` 条目，点击滑开独立 `#memograph-root` 沉浸式大窗/全屏工作台；
  - Slash Commands (`/mg-extract`, `/mg-reextract`, `/mg-open`, `/mg-xray`, `/mg-status`) + 一键同步 Quick Reply 按钮组（`📝 抽取记忆`、`🔄 同步/重抽`、`🗺️ 记忆手稿`、`🔍 召回透视`）；
  - 后台异步抽取时仅在屏幕角落浮现极克制的羊皮纸胶囊进度提示，绝不打断阅读与输入。
- **双暖手稿视觉系统**：
  - **日间羊皮手稿（`warm_parchment`）**：暖棉纸 `#F5EFE4` + 24px 铅笔微点阵、面板 `#FBF7F0`、细框 `#DFD3BE`、铁胆深棕墨水字 `#2B2118`、辅文 `#756452`；
  - **深夜书房暖墨（`night_study`）**：暖胡桃深棕 `#1C1814` + 暖炭卡片 `#25201A` + 细线 `#3D342A` + 羊皮暖白 `#EDE3D2`；
  - **语义墨色**：实体 = 釉青靛蓝（`#2C5266` / `#6FA3B5`）、事件 = 火漆朱砂（`#B85D3B` / `#D97757`）、未决伏笔 = 琥珀金蜡封呼吸环（`#C88A2B`）、心智认知差边 = 梅子黛紫虚弧（`#7A4B7B` / `#B584B8`）、历史失效边 = 淡铅笔划痕虚线；
  - **字体层次**：标题与原文摘录使用衬线体（`Noto Serif SC` / `Georgia`），楼层号/节点 ID/Token/Wire Format 使用等宽体（`JetBrains Mono` / `monospace`）。
- **核心交互视图**：
  1. **记忆星图（Atlas）**：高 DPI `<canvas>` + `d3-force` 60fps 物理布局、缩放/平移/拖拽锁定、**焦点聚光灯（Focal Spotlight）**（悬停/选中高亮 1~2 跳子图，其余平滑淡隐）、底部**古典刻度楼层时间轴滑块**（三色区段实时回放网络生长与状态失效）、右侧滑出**档案检查与纠错抽屉**（原文回跳、手动编辑、实体合并、锁定防覆写、删除）。
  2. **楼层与截断（Chronicle）**：直观展示每楼归属区间（远期 / 截断桥 / 活跃窗）、抽取状态（成功 / 未抽 / MVU 已变更待同步 / 失败）、单楼或批量异步重抽与清洗预览。
  3. **召回透视（Recall X-Ray）**：一键在星图上以暖金光晕高亮上次召回的种子节点与 PPR 多跳扩散路径，并列对照“发给 AI 的 Wire Format 原文”、“人类可读解读”与分桶 Token 占比条。
  4. **预设与规则（Atelier）**：独立副 API 预设库（10 项参数 + 模型拉取 + 连通测试）、独立 Embedding 预设、标签清洗规则 + **自定义添加保险规则 + 实时清洗预览沙盒**、截断深度与受管正则同步控制、Token 预算滑块、Quick Reply 一键安装与备份导入导出。

### 5.1 移动端暖手稿适配规范（`<= 768px` / 触控设备）

为手机竖屏（360px–430px）与移动酒馆浏览器打造原生手账 App 级体验，同时保持桌面端（`> 768px`）零回归：
- **沉浸全屏外壳与安全区**：`100vw × 100dvh` 满屏贴合，尊重 `env(safe-area-inset-top/bottom)`，`overscroll-behavior: contain` 杜绝滚动穿透至酒馆底层聊天；所有表单控件保持 `font-size >= 16px` 防止 iOS Safari 聚焦自动缩放。
- **单手拇指导航架构**：顶部压缩为 `52px` 精简手稿栏（星盘徽记 + 当前角色/状态微脉冲 + 抽取/日志角标/日夜主题/关闭）；四视图切换下沉为底部固定 **暖纸标签栏（Bottom Tab Bar）**，单手大拇指直达。
- **多点触控星图手势（`GraphCanvas`）**：强制 `touch-action: none`；原生支持**双指捏合缩放（Pinch-to-Zoom）+ 双指质心跟随平移**，松开一指无缝过渡不跳变；增大触控命中容差（`+12px`）；搜索与类型筛选折叠为顶部紧凑胶囊浮层，底部时间轴可折叠收起，右上角提供触控友好的 `+/-` 缩放与居中微按钮，释放 85%+ 屏幕给星图本身。
- **档案检查器 Bottom Sheet（`NodeInspector`）**：桌面右侧抽屉在移动端转为底部上滑 **暖纸 Bottom Sheet**，带拖拽手柄支持半屏查看（同步对照上方星图高亮）与展开全屏编辑（88dvh），下滑即可关闭。
- **四视图移动端专属重排**：
  - `Chronicle`：顶部指标转为横向滚动暖纸条，楼层列表转为单列手记卡片（`>= 40px` 触控热区）；
  - `Recall X-Ray`：左右双栏转为分段页签切换（`激活路径与解读` ⇄ `Wire 原文`），满宽阅读无挤压；
  - `Atelier`：左侧导航转为顶部横向滚动胶囊条，副 API/Embedding 预设改为横向卡片选择 + 移动端 1–2 列触控表单，清洗沙盒与开发者日志均转为单列紧凑手记卡片；
  - Toast 状态胶囊自动上移至顶部安全区下方居中悬浮，避开手机底栏与酒馆输入栏。

---

## 6. 实施里程碑与保真度验收标准

1. **里程碑 1（骨架 + 核心契约）**：初始化 Vite + TypeScript + Preact + Vitest 项目与 `manifest.json`，落地全部 TypeScript 类型契约。
2. **里程碑 2（核心记忆引擎 + 宿主集成）**：实现标签清洗、IndexedDB/Ledger 投影、10 项参数独立副 API & Embedding 客户端、抽取器、BM25 + PPR + 双通道混合召回、Wire Format 编码器、受管正则/Interceptor 截断器、MVU 状态机、Slash Commands 与 QR 同步，配全量 Vitest 单测与高保真截断复现基准测试。
3. **里程碑 3（暖色调手稿图谱工作台 UI）**：打造双主题暖手稿 Design System、魔法棒挂载、高 DPI Canvas + `d3-force` 交互星图、时间轴回放、召回 X 光透视、档案纠错抽屉、预设库与自定义标签清洗实时沙盒。
4. **里程碑 4（独立审查 + 端到端构建验证）**：由独立审查代理核查逻辑、接口契约与极端边界（MVU 重试/空回、Swipe 回滚、正则深度同步、Token 预算不超限），修复全部高优问题并验证生产包构建与测试全绿。

---

## 7. Gemini 劫持类酒馆助手插件兼容规范（卢克之光 V10 / 双马尾 v5.2.15）

针对 Gemini 玩家高频同时启用的「卢克之光 V10」与「双马尾插件 v5.2.15」，MemoGraph 内置 5 项源码级兼容机制（均可通过 `settings.compatibility` 配置，零破坏已有存档）：

1. **独立副 API / Embedding 免误劫持直连（`bypassHostFetchHooks`，默认 `true`）**：
   - 对卢克之光 V10：为副 API/Embedding `fetch` 的 `init` 附加不可枚举官方旁路符号 `[Symbol.for('ar6.bypass')]: true` 与 `[Symbol.for('lk.memo.internal-fetch')]: true`（不加非标 HTTP Header，零 CORS 预检风险）；
   - 对双马尾 v5.2.15：直连第三方副 API（非同源 `/api/*` 且非 `st_profile`）懒创建同源空白隐藏 `<iframe>` 的纯净 `contentWindow.fetch`（`dispose()` 时销毁），防止双马尾开启「外部插件接管」时给 MemoGraph 的 JSON 抽取请求硬塞破甲、转图或 `submit_story_output` 工具传输；若用户刻意希望让双马尾/卢克之光代理副模型，可关闭此开关回到宿主 `window.fetch`。
2. **零宽字符 & 盲文占位符归一化与兼容标签规则**：
   - `tagCleaner` 仅在清洗副本中自动剥离零宽字符（`[\u200B-\u200D\uFEFF]`）与盲文空白占位符（`\u2800`），避免双马尾在 `MESSAGE_RECEIVED` 后 `120ms` 延迟就地清洗导致 `proseHash` 失配或实体名裂变；
   - 默认标签规则增补 `<lk_status>` 分流至 `status` 通道，并支持自定义增补任意第三方标签规则。
3. **自动异步抽取沉降延迟（`settleDelayMs`，默认 `350` ms）**：
   - `auto_async` 模式收到 `MESSAGE_RECEIVED` 后先沉降等待双马尾 `120ms` 就地清洗与流式回写稳定后再读正文与 MVU，沉降期间若删楼/切聊天立即取消。
4. **可选 Wire 结构护栏包裹（`fenceWireForGuards`，默认 `false`）**：
   - 默认不围栏，允许卢克之光/双马尾对历史记忆中的敏感原句正常做防拒答转码；开启后注入正文时包裹 `<memograph_memory>\n```memograph\n...\n```\n</memograph_memory>`，命中卢克之光 `LK_STRUCT_SAFE_RE` 代码块护栏，完整锁定实体 ID 与协议结构并计入真实 Token 预算。
5. **悬浮层 `z-index` 共生**：
   - `#memograph-root` 提升至 `2147483635`（模态打开时高于卢克之光悬浮把手 `2147483000`，低于最高系统浮层 `2147483644`），关闭工作台时保持 `pointer-events: none` 绝不遮挡宿主与其他插件悬浮按钮。

