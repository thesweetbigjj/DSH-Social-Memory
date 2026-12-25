# Hakimi Memory+ · 分层记忆、群友画像与真实双向好感度引擎

> **零外部 npm 依赖**（纯 Node.js 22.5+ 内置 `node:sqlite`）的 AI 聊天伙伴长期记忆、立体人物画像、六级多维好感度、夜间 Sleep 离线整理与玻璃拟态 Web 控制台。
>
> ⚠️ **许可协议声明**：本项目衍生自 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara)，严格沿用上游 **`PolyForm Noncommercial License 1.0.0`**（**仅限非商业用途**），完整条款与上游致谢见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

---

## 核心特性

1. **三层 SQLite 记忆架构（L0 / L1 / L2，永不自动遗忘）**
   - **L0 `raw_events`**：群聊与私聊实时消息流，带 `memory_watermarks` 水位线保护，绝不误删尚未整理的对话。
   - **L1 `memory_facts` + FTS5 + 向量混合召回**：支持 SQLite FTS5 + 中文二元分词 BM25 + Ollama 语义向量（默认 `qwen3-embedding:0.6b`，离线自动降级本地 256 维零依赖语义向量）。已禁用 21/30 天自动淘汰与归零衰减。
   - **L2 `member_profiles` + `member_relations`**：自动沉淀群友关系定位、别名、标签、印象摘要、人物间关系网与每日手账。
2. **真实双向互动好感度引擎（杜绝大群潜水虚高）**
   - **六级关系光谱（`-20 ~ 100`）**：`不喜 / 正常 / 熟悉 / 亲近 / 亲密 / 思慕` + `affinity / trust / intimacy` 三维联动。
   - **大群围观防白嫖机制**：只有与机器人本人真实直接对话或 3 分钟内同场互动，才会累计 `interaction_count`、连续陪伴天数与突破被动上限；纯大群跟别人水群的同群路人被动封顶 `8` 分（保持「正常」）。
   - **LLM 双向同场评估 + 代码层防虚高护栏**：专设 `collectDirectBotInteractionBundle` 仅抽样与 `is_self=1` 前后 `±3` 条真实同场互动，并按真实直接互动次数分层封顶，同时保留高好感（≥40）防崩阻尼、熟人善意斗嘴免伤保护与主人锁定保护。
   - **跨群统一融合**：`mergeAllUsersAffectionNow()` 支持同一位群友跨多群自动融合好感与档案。
3. **干净隔离的夜间 Sleep 离线整理**
   - 每次整理强制 `freshSession: true`，彻底根治多群/私聊跨会话串线泄漏。
   - 独立未整理画像扫描 `listUnconsolidatedProfiles`，解决大群空画像死锁。
   - 可选群聊唤醒带入主人私聊记忆（`includeOwnerPrivate: true`），显式标注 `[私聊·自判是否提及]`，让角色自己判断公开场合说不说。
4. **独立玻璃拟态可视化控制台（`public-memory/`）**
   - 开箱即用，支持记忆事实检索/编辑/归档、群友立体画像与别名维护、多维好感榜单与日志审计、关系羁绊 Canvas 星图、冲突仲裁、DLQ 重放与 Sleep 模型切换。

---

## 快速开始（零依赖，无需 `npm install`）

环境要求：**Node.js >= 22.5.0**（内置 `node:sqlite`）。

```bash
# 1. 复制示例配置（可选，按需填写你的 roleName / ownerQQ / consoleToken）
cp config.example.json config.json

# 2. 直接启动独立控制台
node server.js
```

启动后浏览器打开：
- **记忆与画像控制台**：`http://127.0.0.1:3108/memory`
- **健康检查**：`http://127.0.0.1:3108/healthz`

---

## 作为模块嵌入你的 QQ / OneBot / DSH 机器人

```js
import { createHakimiMemoryRuntime } from './src/index.js';

const memory = createHakimiMemoryRuntime({
  rootDir: process.cwd(),
  stateDir: './state',
  getCfg: () => ({
    ownerQQ: '你的QQ号',
    socialV2: {
      affection: {
        enabled: true,
        autoBackgroundEval: true,
        mergeAllUserAffection: true,
        maxStepGain: 25,
        maxStepDrop: 20,
      },
    },
  }),
  getRoleName: () => '你的角色名',
  getOwnerCallName: () => '主人',
});

// 1. 记录群聊 / 私聊消息
memory.recordChatMessage({
  scope: 'group:123456',
  groupId: '123456',
  userId: '987654',
  nickname: '群友A',
  text: '今天天气不错',
  isSelf: false,
  atBot: true,
});

// 2. 唤醒回复前注入相关记忆、在场熟人名册与关系网
const hint = memory.renderSpeakerPortraitHint({
  scope: 'group:123456',
  groupId: '123456',
  userId: '987654',
  query: '天气',
  includeOwnerPrivate: true,
});

// 3. 挂载控制台 HTTP API 到你现有的 http.Server
// await memory.handleApiRequest(req, res, url, { sendJson, readBody });
```

---

## 相比原版的重点修复与增强

- **修复跨 scope 私聊泄漏**：`sleep-llm.js` 强制 `freshSession: true`，避免 Sleep 整理复用上下文草稿导致私聊事实误写入群聊。
- **修复全员卡死 24 分**：开启 `autoBackgroundEval` 并在夜间 Sleep 接入自动 LLM 好感评估与跨群融合键 `mergeAllUserAffection`。
- **修复大群潜水路人虚高反超老熟人**：重构被动升温（未与本体互动封顶 8 分）与 `collectDirectBotInteractionBundle` 真实双向同场抽样 + 代码层防虚高护栏。
- **修复画像整理死锁与控制台截断**：新增 `listUnconsolidatedProfiles` 按发言量优先补齐空画像；列表优先展示已有真实画像的成员。
- **修复 `interaction_count` 恒为 0**：`recordEvent` 统一兼容 `atBot` 与 `isDirectToBot`，并自动识别私聊与 3 分钟内同场接话。
- **修复未整理消息被提前裁剪**：`raw_events` 裁剪新增 `memory_watermarks` 保护。

---

## 隐私与安全提醒

- `.gitignore` 已默认排除 `state/`、`*.sqlite*`、`config.json` 与 `.env`。
- **请勿**将包含真实聊天记录、群友 QQ 号或 API Key 的数据库和配置文件提交到公开仓库。

---

## 协议与上游致谢

本项目采用 **[`PolyForm Noncommercial License 1.0.0`](./LICENSE)**（仅限个人/非商业用途；修改与再分发时须保留原许可协议与 `Required Notice`）：

- **Required Notice**: `Copyright 2026 Derpyu520 and qq-bridge contributors`
- 衍生自 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara)（PolyForm Noncommercial License 1.0.0）
- 桥接架构沿革自 `Derpyu520/qq-bridge`（MIT）
- 六级好感度与防崩阻尼理念参考 [`feiyunming/maibot-affection-system`](https://github.com/feiyunming/maibot-affection-system)（MIT）
