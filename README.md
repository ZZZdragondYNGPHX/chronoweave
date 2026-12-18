<img src="assets/icon.svg" width="64" height="64" alt="ChronoWeave">

# ChronoWeave Next

ChronoWeave 是面向 SillyTavern 的**认知隔离、活态默契、网状记忆与隔离式世界推演**扩展。当前版本为 **1.0.0-alpha.0**（ChronoWeave Next 架构重建版），采用六原语不可变认知底座与权限先行生成管线，将长对话中的事实、角色主观信念、有界二阶心智、私人默契、长期承诺与离场世界推演统一到同一版本化快照中，在零篡改原聊天正文的前提下，减少长对话失忆、状态吃书与角色全知穿帮。

> **破坏性重建说明（1.0.0-alpha.0）**
> - 本版本采用全新的本地存储命名空间（`cw1_*`、Manifest v3、导出备份 Bundle v2、向量分片 `CWV1` v1 与浏览器分片缓存 `chronoweave-chunk-cache-v1`），**不读取、不迁移、也不删除**旧版 MemoGraph / 0.4.x 的 `mg_*` 文件与旧版 IndexedDB 数据。
> - 如宿主仍残留旧版 `memograph-managed-truncate-regex` 截断正则，工作台会以**只读方式**发出冲突提示，不会静默修改宿主旧规则，请按提示在 SillyTavern 正则扩展中手动停用或删除。
> - 实际抽取、召回与演绎效果取决于所配置的副模型/主模型能力、标签清洗规则与预算设置，不等同于完整无截断上下文；真实主/副模型与真实 SillyTavern 会话下的防穿帮率与延迟表现需在实际环境中结合工作台透视工具进一步校准。

## 核心能力

### 1. 六原语认知底座与精简三段抽取
- **单一真相源**：底层由 `SourceRevision`、`EvidenceSpan`、`Entity / Mention`、`Proposition`（受控谓词注册表）、`Observation`、`Assertion`（世界事实 `world` / 一阶信念 `belief` / 有界二阶心智 `meta`）与不可变 `RevisionOp` DAG 构成，所有人工编辑、合并、锁定、撤回、隐私擦除与剧情失忆均走同一修订链。
- **确定性提交编译**：本地先将正文切分为带精确坐标的证据片段，单次副模型调用仅输出锚定片段的精简叙事证据，再由确定性提交编译器维护楼内顺序状态槽、AGM 信念修订、实体类型不可变校验与有界二阶心智更新。
- **五类显式遗忘语义**：严格区分**检索热度衰减**（不丢失真相）、**角色记忆模糊**（检索温和降权）、**角色剧情失忆**（仅收缩该角色信念，保留客观事实与历史切面）、**AGM 错误信念修订**（保留历史 `supersededAt`）与**用户删除/隐私擦除**（全链路彻底清除）。

### 2. 权限先行防全知与近楼层 `chatCopy` 脱敏
- **权限先于文本解析**：访问权限与受众仅由 SillyTavern 群聊 `GROUP_MEMBER_DRAFTED`、当前角色卡身份及防护策略决定，彻底切断提问措辞或名称提及对权限的提权路径；严格模式下遇到未解析群聊发言者或楼层映射歧义时执行 Fail-Closed `abort(true)`。
- **四档认知防护模式**：
  - `off`：全知基线；
  - `advisory_affirmative`：温和正向防护（正向心智摘要，移除“不要提某秘密”类负向提示）；
  - `scene_partitioned`（新对话默认）：单卡多角色分仓模式——**场外秘密硬隔离**（在场角色均无授权的场外线索物理不注入），场内多角色采用正向结构化分仓（单次主模型调用属高质量软隔离）；另提供默认关闭的高级选项**分角色独立生成（Dual-Pass Isolated Generation）**，在审讯/密谈等高敏场景以额外副/主模型请求换取场内物理隔离；
  - `strict_speaker`：严格发言者隔离，专攻 ST 群聊与极致单视角沉浸。
- **近楼层请求副本脱敏**：仅在发往主模型的请求副本（`chatCopy`）上本地剥离显式认知块（如 `<inner_thought>`、`<private>`、`<offstage>` 等）与确证未见证/已隐私擦除的近楼层片段，**绝不篡改原始聊天记录**；中文括号心理描写保留为独立可选开关（默认关闭）。

### 3. 三档极简召回与 L0–L3 记忆巩固
- **范围化向量与缓存授权索引**：向量绑定 `{ sourceRevision, contentHash, modelFingerprint, representationVersion, disclosureScope }`，禁止全知实体大摘要向量进入受限视角；授权检索索引按快照与受众稳定缓存。
- **三档透明召回模式**：**纯本地（`local_only`，严格零网络请求）**、**混合召回（`hybrid_recall`，允许实时查询 Embedding）**、**语义精选（`semantic_curated`，叠加至多 1 次 Decision 或 Rerank）**。
- **L2 / L3 闲时巩固**：
  - **L2 长期关系与真实言行风格实例**：后台非阻塞巩固视角安全的角色言行摘录（Exemplars）、关系轨迹、信任信号与生命周期承诺（`pending | fulfilled | cancelled | superseded | expired`）；
  - **L3 场景驱动章节弧**：依据场景切换、时间跃迁、承诺结案与叙事转折自然切分章节（以配置楼层数为上限兜底），记录 `sourceAssertionIds` 实现按断言依赖精准失效，并支持视角安全（`shared` / `actor`）章节。

### 4. 活态默契、授权视角单步节拍、三级防穿帮哨兵与定向重 Roll
- **五段式活态默契（Living Covenants）**：区分信号观察（`observed_signal`）、含义习得（`learned`）、怀疑/误解/撤销与缔结者二阶察觉（`originatorAwareness`），零 LLM 前台触发主动发起、回应、截胡与错过余波；受众投影按可见历史统一重放，不因场外未见证事件抹除或篡改角色已知邀请。
- **授权视角单步叙事节拍（实验 · 默认关闭 · 零新增请求）**：纯本地、无持久化账本，仅在单角色受限视角下，当使用续写或玩家发送「继续」/短应答且出现停滞、到期伏笔或已知疑点时，向 `chronoweave_stage` 补充至多 1 条 `≤ 64 Token` 双边界正向推进提示（绝不越权泄密、绝不替玩家做决定、预算紧张时优先完整保留纠错与认知锚点）。
- **三级顺序防穿帮哨兵（独立于默契模块开关）**：
  - **Tier 1A（默认开）**：生成前预建受限索引，生成后本地按楼内顺序毫秒级快检；
  - **Tier 1B（默认开）**：抽取后全量顺序审计（缺席越权、Sally-Anne 过时状态跳跃、未揭露身份泄密、默契越权与基于已有本地向量的语义改写审计；无向量时诚实标注降级且不发远程请求）；人工裁决「标为角色猜测」直接写回分支作用域的 `Assertion(belief, suspects)`；
  - **Tier 2（严格 Opt-in，默认关闭）**：仅在用户显式开启时由副模型后台裁判隐性行为全知与二阶逻辑穿帮。
- **一次性定向纠偏重 Roll（`RerollIntent`）**：绑定分支头与唯一 `nonce`，仅向重 Roll 注入该角色允许知晓的正向锚点（零秘密复述），消费、取消或切分支即销毁。

### 5. 隔离式世界脉搏推演（World Pulse）
- 张力驱动三阶演进（零 Token 本地微涟漪 / 局部幕后织网 / 全景时代推演），默认关闭、可按对话独立启停。
- **离场 NPC 视角隔离规划**：离场 NPC 行动规划仅输入该角色自身授权视图（仅同权角色合批），经独立客观世界规则校验后进入完整传播状态机（`proposed → validated → committed → observable → received → accepted | doubted | rejected`），前台仅注入外部可感知结果（`observableSummary`）。

### 6. 三域工作台、认知安全导出与 Open API v2
- **工作台诊断升级**：包含**角色主观视野透视器**（已知实体/事实与记忆清晰度、过时信念、二阶心智、L2 风格实例与关系轨迹、隐藏盲区计数）、**近楼层脱敏对比预览**、**悬空锁定清理**及**旧版正则冲突只读横幅**。
- **认知安全新季 / 世界书导出**：显式分为**公开世界资料（默认）**、**指定角色视角资料**与**作者全知归档**三档；作者全知归档导出为 World Info JSON 时全部条目强制标记 `disable: true`、`constant: false`，防止全知秘密经世界书侧门回灌主模型。
- **Open API v2（`2.0.0`）与独立酒馆助手脚本**：废弃默认全知顶层入口，显式提供 `forPlayer()`、`forActor(actorId)`、`forAudience(actorIds)` 与 `forDirector()` 四类深度冻结只读门面，以及纯本地防剧透行动提示 `cognition.getActionHints()`，详见 [开放 API v2 文档](docs/open-api.md)。外围玩家交互（如玩家行动草稿条）与记忆内核物理隔离，提供可直接由酒馆助手导入的 [scripts/chronoweave-action-bar.json](scripts/chronoweave-action-bar.json) 与可读源码 [scripts/chronoweave-action-bar.js](scripts/chronoweave-action-bar.js)（用法见 [scripts/README.md](scripts/README.md)），不打入 `dist/index.js`。

## 常用斜杠命令

- `/cw-open`：打开 ChronoWeave 工作台
- `/cw-extract [楼层]`：抽取指定楼层或全部待抽取楼层
- `/cw-reextract [楼层]`：重抽指定楼层（默认最新楼）
- `/cw-status`：查看当前聊天的抽取进度与活跃任务
- `/cw-xray`：打开召回透视并运行一次预览
- `/cw-covenant`：打开默契与舞台视图并汇报待处理告警数
- `/cw-stage`：本地预览当前在场角色、视角与默契契机
- `/cw-diff [楼层]`：对比指定楼层多个 Swipe 的五维因果分叉
- `/cw-sim [Nd]`：触发一次后台世界脉搏推演（传入如 `3d` 执行时光跃迁）

## 安装与构建

仓库地址：<https://github.com/ZZZdragondYNGPHX/chronoweave>

在 SillyTavern 扩展管理面板填入仓库地址安装并刷新页面即可；手动安装可将目录放入 `public/scripts/extensions/third-party/chronoweave`。

开发与本地验证命令：

```bash
npm run typecheck
npm test
npm run build
```

更多模块职责与不变量说明见 [架构文档](docs/architecture.md)，第三方插件接入见 [开放 API v2 文档](docs/open-api.md)。
