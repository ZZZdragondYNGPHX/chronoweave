# ChronoWeave 独立酒馆助手脚本

本目录存放**与 ChronoWeave 主扩展物理隔离**的独立外围脚本（**不会**打包进 `dist/index.js`），用于在保持 ChronoWeave 记忆内核纯净的前提下，按需扩展前台交互体验。

## 1. 玩家行动草稿条（`chronoweave-action-bar.js`）

### 功能与边界
- **默认折叠、零强迫**：挂载在 SillyTavern 输入框上方（无标准输入容器时退化为右下角浮条），默认仅显示一枚「`接下来可以……`」药丸按钮；展开后展示最多 **3 条** 基于当前玩家视角可见线索生成的行动草稿。
- **防剧透（只读 `api.forPlayer()`）**：全程**仅**调用 ChronoWeave Open API v2 的受限玩家门面 `api.forPlayer()` 与 `player.cognition.getActionHints()`，**绝不调用 `forDirector()`**，不会把 NPC 独知秘密或场外未见证内容剧透给玩家。
- **零侵入输入保护**：
  - 点击卡片只向 `#send_textarea` 填入草稿并聚焦，**绝不自动发送**；
  - 若输入框中已有玩家手写草稿，首次点击只给出轻提示并保留原内容，仅在玩家保持草稿不变、再次点击同一张卡时才替换；
  - 切换聊天、切换 Swipe 或删除楼层时立即清空过期卡片并禁用按钮，点击和润色前均二次核对实时快照指纹，杜绝跨视角混入旧草稿。
- **抽取滞后诚实提示**：当最新可见楼层尚未抽取时，明确展示「基于截至 `fN` 记忆（最新楼层尚未抽取）」。
- **可选 `generateRaw` 润色（默认关闭，主动点击触发）**：仅在检测到酒馆助手 `generateRaw` 且用户主动点击「`润色草稿`」时发起一次轻量请求，只发送当前玩家已知的行动思路与最近 1–2 条公开事件摘要，绝不自动消耗 Token。

### 安装方式（酒馆助手 / JS-Slash-Runner）

> **重要**：酒馆助手（JS-Slash-Runner）的「导入」按钮只接受标准脚本 `.json` 格式，不直接导入裸 `.js` 文件。

1. 确认已安装并启用 ChronoWeave（需支持 Open API v2 `forPlayer()` 与 `getActionHints()`）以及 **酒馆助手（JS-Slash-Runner / Tavern Helper）**。
2. **方式一（推荐 · 一键导入 `.json`）**：
   - 打开酒馆助手的「脚本」面板 → 点击「**导入**」→ 目标选择「**全局脚本**」；
   - 选择本目录的 **[chronoweave-action-bar.json](./chronoweave-action-bar.json)**（导入后酒馆助手默认设为关闭状态，手动开启该脚本的启用开关即可）。
3. **方式二（手动粘贴 `.js` 源码）**：
   - 在酒馆助手点击「**+ 脚本**」→ 选择「**全局脚本**」→ 填入名称 → 将 [chronoweave-action-bar.js](./chronoweave-action-bar.js) 完整粘贴到脚本代码框中保存并启用。
4. 支持热重载幂等挂载与 `pagehide` 自动清理；如需手动卸载，可在浏览器控制台执行：
   ```js
   window.__CW_ACTION_BAR_CLEANUP__?.();
   ```
