# ChronoWeave 统一记忆开放 API（v2.0.0）

ChronoWeave Next 在 SillyTavern 页面全局挂载冻结只读门面 `globalThis.ChronoWeaveAPI`（`apiVersion: '2.0.0'`、`schemaVersion: 2`）。

相比 v1，v2 采用**破坏性清爽升级**：废弃了顶层默认全知入口（不再提供 `api.memory` / `api.cognition` / `api.temporal` / `api.world`），要求调用方显式选择四类只读门面之一：
- **`api.forPlayer()`**：绑定当前活动聊天唯一玩家角色的受限只读门面（Fail-Closed，专为防剧透玩家行动建议与酒馆助手脚本设计）；
- **`api.forActor(actorId)`**：单角色受限只读门面；
- **`api.forAudience(actorIds)`**：多角色共同知识交集只读门面；
- **`api.forDirector()`**：显式作者/导演全知只读门面。

完整 TypeScript 类型定义以 [`src/types/openApi.ts`](../src/types/openApi.ts) 为单一真相源。

---

## 核心安全边界与诚实说明

1. **防误用门面隔离**：`forPlayer()`、`forActor(actorId)` 与 `forAudience(actorIds)` 永久绑定受限视角，接口不接受 `perspective` 覆盖或 `fogOfWar: 'god'`（若运行时强行传入此类非法参数将直接抛出 `ChronoWeaveApiError('INVALID_ARGUMENT')`）。`forPlayer()` 复用内核玩家实体判定，若当前聊天未识别到玩家角色抛 `NOT_FOUND`、存在多个候选未合并玩家实体抛 `NOT_READY`、切换聊天或玩家角色变更后旧门面立即失效并抛 `NOT_FOUND`。多角色门面 `forAudience` 严格取所有受众共同授权的**知识交集**，绝不取并集。
2. **浏览器同页内存边界**：ChronoWeave 与其他 SillyTavern 前端扩展运行在同一浏览器页面 JS 环境中。`forDirector()` 与受限门面保障的是 ChronoWeave 对外 API 自身的零误用边界与零秘密默认外泄，而非操作系统级进程沙箱。
3. **只读、深冻结与零密钥**：顶层 API 与所有派生门面均已 `Object.freeze`；所有返回快照均经过深拷贝、递归冻结与敏感文本脱敏，自动剥离 `apiKey`、`settings`、`devLogs`、`controller`/`storage` 引用与大体积 `embedding` 向量；`Map`/`Set` 统一转为只读数组，可直接序列化为 JSON。
4. **纯本地无副作用**：所有召回、舞台编译、世界注入预览、L2 巩固读取与 Swipe 差分均为纯本地只读计算，绝不改写运行时快照、不写盘、不触碰宿主 Prompt 槽位、不发起远端模型请求。
5. **卸载传播**：当 ChronoWeave 停用、卸载或控制器 `dispose()` 后，顶层 API 以及**此前已创建的所有 `forActor` / `forAudience` / `forDirector` 门面实例**上的全部方法都会立即抛出 `ChronoWeaveApiError('DISPOSED')`。

---

## 发现机制与生命周期

ChronoWeave 声明 `loading_order: 15`。建议同时兼容同步探测与 `window` 事件：

```js
function bindChronoWeave(api) {
  api.ready().then(() => {
    const status = api.getStatus();
    if (!status.chatId) return;

    // 显式选择受限角色门面或导演门面
    const director = api.forDirector();
    const { data: lin } = director.memory.resolveEntity('林霜');
    const linView = api.forActor(lin.id);

    const { data: exemplars } = linView.cognition.getStyleExemplars();
    console.log('林霜真实言行实例:', exemplars);
  });

  const offGraph = api.events.on('graph_updated', (ev) => {
    console.log('图谱已更新:', ev.chatId, ev.revision, ev.branchSignature);
  });

  window.addEventListener('chronoweave:api-disposed', () => {
    offGraph();
  }, { once: true });
}

if (globalThis.ChronoWeaveAPI) {
  bindChronoWeave(globalThis.ChronoWeaveAPI);
} else {
  window.addEventListener('chronoweave:api-ready', (e) => {
    bindChronoWeave(e.detail);
  }, { once: true });
}
```

- **就绪事件**：`CustomEvent('chronoweave:api-ready', { detail: api })`
- **卸载事件**：`CustomEvent('chronoweave:api-disposed', { detail: event })`
- **顶层元数据与工具**：
  - `api.apiVersion`：`'2.0.0'`
  - `api.schemaVersion`：`2`
  - `api.pluginVersion`：当前清单版本（如 `'1.0.0-alpha.0'`）
  - `api.capabilities`：`{ memory: true, cognition: true, temporal: true, world: true, events: true, utils: true, readOnly: true, localRecall: true, scopedFacades: true, l2Consolidation: true, playerFacade: true, narrativePacing: true }`
  - `api.isReady()` / `api.ready()` / `api.getStatus()`
  - `api.events.on(eventName, listener)`：支持 `ready`、`disposed`、`chat_changed`、`graph_updated`、`covenants_updated`、`simulation_updated`、`recall_completed`、`stage_compiled`、`extraction_status`（仅携带元数据，不含故事秘密）
  - `api.utils.cleanTags(text)` / `api.utils.estimateTokens(text)`

---

## 统一返回信封与错误码

```ts
interface ApiSnapshot<T> {
  readonly chatId: string;
  readonly branchSignature: string;
  readonly revision: number;
  readonly data: ApiValue<T>; // 递归只读；Map/Set 转为只读数组；剔除 embedding
}
```

所有错误均为 `ChronoWeaveApiError` 实例，携带稳定 `code`：

| 错误码 | 含义 |
| --- | --- |
| `DISPOSED` | ChronoWeave 已停用或卸载（含此前创建的子门面） |
| `NOT_READY` | 尚未初始化完成、存在未决删楼/删 Swipe 事务，或严格模式未解析当前发言人 |
| `NO_ACTIVE_CHAT` | 当前无已加载的活动聊天，或聊天尚未与宿主同步 |
| `INVALID_ARGUMENT` | 参数无效、受限门面强传越权选项（如 `perspective` / `fogOfWar: 'god'`）或实体名多义冲突 |
| `FEATURE_DISABLED` | 对应功能（认知舞台或世界脉搏推演）在当前聊天未开启 |
| `NOT_FOUND` | 指定实体、事件、楼层或推演快照在当前切面与视角下不可见或不存在 |

---

## 三类显式门面接口总览

### 1. 受限门面：`api.forPlayer()`、`api.forActor(actorId)` 与 `api.forAudience(actorIds)`

参数校验：`forPlayer()` 不接受参数，自动绑定当前活动聊天的唯一玩家角色实体（0 个玩家抛 `NOT_FOUND`，多玩家歧义抛 `NOT_READY`，切聊天或玩家实体变更后需重新获取）；`forActor` 要求非空字符串；`forAudience` 要求非空字符串数组（自动去重）。返回 `ChronoWeaveScopedFacade`，选项仅允许 `asOfFloor`（以及 `recall` 的 `scope` / `useStoredEmbeddings` / `totalTokens`、`l2` 的 `maxExemplars`、`state` 的 `slot`、`world.getSnapshot` 的 `fogOfWar?: 'player'`）：

| 命名空间 | 方法 | 说明 |
| --- | --- | --- |
| `memory` | `getSnapshot` / `listEntities` / `getEntity` / `resolveEntity` / `listEvents` / `listEdges` / `listOpenLoops` / `listChapters` / `listSpans` / `getChronicle` / `recall` | 全部经过受限视角过滤；`listChapters` 自动排除全知章节、仅返回授权的 `shared`/`actor` 章节；`recall` 输出不含 `excludedItems`；不暴露可能泄露他方状态的 `getLastRecall` |
| `cognition` | `getActorView` / `getAudienceView` / `getCharacterProfile` / `getStyleExemplars` / `getRelationships` / `getCommitments` / `compileStage` / `getActionHints` / `listCovenants` / `listContinuityAlerts` | 返回视角安全的 `ActorWorldView`（含二阶心智 `meta`）、L2 真实言行实例、关系轨迹、生命周期承诺、脱敏默契与告警、纯本地认知舞台编译，以及严格受限的纯本地行动提示 `getActionHints`（独立按授权分支与返回内容计算 `branchSignature`/`revision`，防全局修订号侧信道泄露） |
| `temporal` | `getTimeline` / `getFloorClock` / `getTimeSpan` / `getEntityStateHistory` / `getStatesAtFloor` / `getEventTemporalMeta` / `getSnapshotAsOf` | 所有时间锚点与状态演化均经受限视角重放与脱敏（场外跨日与未见证锚点不透传） |
| `world` | `getStatus` / `getSnapshot` / `getInjectionPreview` | 永久锁定玩家/受众信息迷雾（`fogOfWar: 'player'`），仅暴露外部可感知且无秘密词的 `observableSummary` |

### 2. 导演门面：`api.forDirector()`

显式全知只读门面（`ChronoWeaveDirectorFacade`），适用于作者工具、审校面板与调试扩展：

| 命名空间 | 方法 |
| --- | --- |
| `memory` | `getSnapshot` / `listEntities` / `getEntity` / `resolveEntity` / `listEvents` / `listEdges` / `listOpenLoops` / `listChapters` / `listSpans` / `getChronicle` / `getTruncationPlan` / `getLastRecall` / `recall`（支持可选 `perspective` 与 `asOfFloor`） |
| `cognition` | `assessKnowledge` / `compareWorldVsActorBeliefs` / `getL2Summary` / `getCharacterProfile` / `getPerspectiveView` / `getTurnContext` / `compileStage` / `getActionHints` / `getLastStageBriefing` / `listCovenants` / `listContinuityAlerts` |
| `temporal` | `getTimeline` / `getFloorClock` / `getTimeSpan` / `getEntityStateHistory` / `getStatesAtFloor` / `getEventTemporalMeta` / `getSnapshotAsOf` / `diffSwipes` |
| `world` | `getStatus` / `getSnapshot`（支持 `fogOfWar: 'player' \| 'god'`） / `getInjectionPreview` |

---

## 典型接入示例

### 示例 1：受限角色视角检索与 L2 风格/关系读取

```js
const api = globalThis.ChronoWeaveAPI;
if (api?.isReady()) {
  const actorApi = api.forActor('lin');
  const { data: recalled } = actorApi.memory.recall('铜钥匙', { scope: 'all', totalTokens: 1200 });
  const { data: exemplars } = actorApi.cognition.getStyleExemplars({ maxExemplars: 3 });
  const { data: relations } = actorApi.cognition.getRelationships();
  console.log({
    recalledCount: recalled.activatedEventIds.length,
    exemplars,
    relations,
  });
}
```

### 示例 2：多角色共同知识交集（审讯/群聊协作）

```js
const sharedApi = globalThis.ChronoWeaveAPI.forAudience(['lin', 'chen']);
const { data: sharedView } = sharedApi.cognition.getAudienceView();
const { data: sharedEvents } = sharedApi.memory.listEvents();
console.log('双方共同知晓的事件数:', sharedEvents.length, '共同已知实体数:', sharedView.entities.length);
```

### 示例 3：导演门面比对世界真相与角色过时信念

```js
const director = globalThis.ChronoWeaveAPI.forDirector();
const { data: diffs } = director.cognition.compareWorldVsActorBeliefs('lin');
const { data: l2 } = director.cognition.getL2Summary();
console.log('林与世界真相的认知差异:', diffs, 'L2 巩固角色数:', l2.actors.length);
```

### 示例 4：防剧透玩家行动草稿条（酒馆助手脚本零 `forDirector()` 接入）

```js
const hostWin = window.parent && window.parent !== window ? window.parent : window;
const api = hostWin.ChronoWeaveAPI;
if (api?.isReady() && typeof api.forPlayer === 'function') {
  const player = api.forPlayer();
  const { data } = player.cognition.getActionHints();
  console.log('玩家视角可见行动建议:', data.hints, '抽取是否最新:', data.extractionCurrent);
}
```

完整开箱即用的酒馆助手导入包见 [scripts/chronoweave-action-bar.json](../scripts/chronoweave-action-bar.json)（可读源码见 [scripts/chronoweave-action-bar.js](../scripts/chronoweave-action-bar.js)，安装说明见 [scripts/README.md](../scripts/README.md)）。
