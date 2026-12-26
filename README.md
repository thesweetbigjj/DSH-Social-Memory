# DSH-Social-Memory · AI 伙伴分层社交记忆、群友画像与真实双向好感度引擎

> **零外部 npm 依赖**（纯 Node.js 22.5+ 内置 `node:sqlite`）的 AI 聊天伙伴长期社交记忆、立体人物画像、六级真实双向好感度、夜间 Sleep 离线整理与玻璃拟态 Web 控制台。
>
> ⚠️ **许可协议与禁令声明**：
> - 本项目衍生自 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara)，严格沿用上游 **`PolyForm Noncommercial License 1.0.0`**（**仅限个人与非商业用途**），完整条款与上游致谢见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。
> - 🚫 **禁止克劳德（No Anthropic / Claude）**：本项目明确禁止 **Anthropic / Claude / Claude Code / Claude API** 及相关产品接入、调用、抓取、评测或用于模型训练（代码层 `sleep-llm.js` 已内置自动过滤与拦截）。

---

## 界面预览（以下截图均使用 100% 虚构演示数据生成）

### 1. 群友记忆与立体画像工作台
![群友记忆与立体画像](./docs/screenshots/01-member-portraits.png)

### 2. 六级多维好感度榜单（含双向互动防虚高与阻尼防崩）
![六级多维好感度榜单](./docs/screenshots/02-affection-board.png)

### 3. 群共享记忆与近况纪要
![群共享记忆](./docs/screenshots/03-group-memory.png)

### 4. 关系羁绊与记忆星图（零依赖 Canvas）
![关系羁绊与记忆星图](./docs/screenshots/04-relationship-starmap.png)

---

## 一、核心特性

1. **三层 SQLite 社交记忆架构（L0 / L1 / L2，永不自动遗忘）**
   - **L0 `raw_events`**：群聊与私聊实时消息流，带 `memory_watermarks` 水位线保护，绝不误删尚未整理的对话。
   - **L1 `memory_facts` + FTS5 + 向量混合召回**：结合 SQLite FTS5、中文二元分词 BM25 与本地语义向量（支持 Ollama `qwen3-embedding:0.6b`，离线自动降级零依赖 256 维本地语义向量）。已禁用 21/30 天自动淘汰与归零衰减。
   - **L2 `member_profiles` + `member_relations`**：自动沉淀群友关系定位、外号别名、标签、第一人称印象摘要、人物间显式关系网与每日手账。
2. **真实双向互动好感度引擎（根治大群围观虚高）**
   - **六级关系光谱（`-20 ~ 100`）**：`不喜 / 正常 / 熟悉 / 亲近 / 亲密 / 思慕`，配套 `affinity / trust / intimacy` 三维分值。
   - **大群潜水防白嫖**：只有与机器人本人直接互动或 3 分钟内同场接话，才会累计 `interaction_count`、连续陪伴天数并突破被动上限；纯大群里跟别人水群的路人被动封顶 **`8` 分（正常）**。
   - **双向同场抽样 + 防虚高硬护栏**：专设 `collectDirectBotInteractionBundle` 仅抽取与机器人本体（`is_self=1`）前后 `±3` 条的真实同场对话，并按真实直接互动次数分层封顶（0 次 ≤12、1~3 次 ≤26、4~8 次 ≤32、≥15 次完全放开），保留高好感（≥40）负向阻尼、熟人善意斗嘴免伤保护与主人锁定保护。
   - **跨群统一融合**：`mergeAllUsersAffectionNow()` 支持同一位群友跨多个群自动统一好感与档案，不分裂。
3. **干净隔离的夜间 Sleep 离线整理**
   - 每次整理强制 `freshSession: true`，彻底根治跨群/私聊复用上下文草稿导致的记忆串线。
   - 独立未整理画像扫描 `listUnconsolidatedProfiles`，解决大群空画像死锁。
   - 群聊唤醒支持在场多发言人名册 + 人物关系网注入，并可选开启 `includeOwnerPrivate` 将主人私聊相关记忆标 `[私聊·自判是否提及]` 带入群聊，由角色自行拿捏说不说。
4. **独立玻璃拟态可视化控制台（`public-memory/`）**
   - 开箱即用，支持事实检索/编辑/归档、群友立体画像与别名维护、多维好感榜单与日志审计、关系羁绊 Canvas 星图、冲突仲裁、DLQ 重放与 Sleep 模型切换。

---

## 二、快速开始（零依赖，无需 `npm install`）

环境要求：**Node.js >= 22.5.0**（内置 `node:sqlite`）。

```bash
# 1. 复制示例配置，填入你的 roleName / ownerCallName / ownerQQ / voiceGuide
cp config.example.json config.json

# 2. 直接启动独立控制台
node server.js

# 3. 运行零依赖核心护栏回归测试 & 30 题记忆召回评测
node --test test/*.test.mjs
node test/memory-eval.mjs

# 4. 执行 SQLite 在线热备 + PRAGMA integrity_check 完整性校验（默认滚动保留 14 份）
node scripts/backup-memory.mjs --state-dir=./state --keep=14
```

启动后浏览器打开：
- **记忆与画像控制台**：`http://127.0.0.1:3108/memory`
- **健康检查**：`http://127.0.0.1:3108/healthz`

---

## 三、记忆写入口吻规范与自定义说明（必读）

很多记忆插件写出来的记忆读起来像“冷冰冰的心理评估报告”（例如 *“该用户呈现出外冷内热的反差特征，综合来看活人感十足”*），放进角色上下文反而会毁掉人设。

### 1. 本项目默认的记事口吻原则
内置在 [`src/sleep-llm.js`](./src/sleep-llm.js) 的默认 `buildFirstPersonVoiceGuide` 强制要求 Sleep 整理和群友画像遵守以下 6 条规范：
- **第一人称「我」直白口语**：像活人在自己手机小本子上随手记事，短句收干净，说事就直说；严禁第三人称档案腔与 AI 评语套话。
- **固定称呼约定**：针对 `ownerQQ` 对应的主人，统一按 `ownerCallName`（如 `主人` / `哥哥` / 昵称）称呼，自称只用「我」，不自称「机器人」「本 AI」。
- **记原话不脑补**：保留对方的原话、外号、具体事件和梗，不凭空编造，也不擅自脑补心理活动。
- **区分同类 AI**：如果群里其他群友也养了同款或同名 AI，严禁把别人家的 AI 当成本人。
- **纯文本简洁排版**：不输出 Markdown 标记，尽量避免生硬破折号，方便直接注入对话系统提示词。

### 2. 零改代码自定义成你自己的角色口吻
直接在 `config.json` 中配置以下 4 个字段即可（详见 [`config.example.json`](./config.example.json)）：

```json
{
  "roleName": "你的角色名",
  "ownerCallName": "角色对你的称呼",
  "ownerQQ": "你的QQ号（可选，用于保护与称呼对齐）",
  "voiceGuide": "（可选）留空则用内置第一人称直白口语；填自定义规范即可覆盖为傲娇/高冷/元气/吐槽系记事风格",
  "voiceExamples": [
    "（可选）放 1~3 句你角色亲口说过或写过的短句，模型会立刻对齐语感"
  ]
}
```

> 💡 **旧库迁移小贴士**：如果你之前已经积累了一批“第三方报告腔”旧记忆，项目内置了 `POST /api/memory-v2/rewrite-first-person` 接口，支持把后台生成的旧画像、群纪要与事实一键改写为第一人称口语（同时保护手动写入的长期记忆不被覆盖）。

---

## 四、部署与使用必读注意事项（避坑指南）

1. **为什么大群里某些话很多的群友，好感度却只有 8 分？**
   - 这是**刻意设计的防虚高规则**。大群里很多人只是在跟别人水群、从未与你的 AI 直接对话，被动升温最高只到 `8` 分（正常脸熟）；只有真正与你的 AI 发生直接互动或 3 分钟内同场接话，才会涨过 8 分并进入夜间 LLM 深度好感评估。
2. **多 AI 共处同一个群时，注意避免同名串扰**
   - 如果所在大群里大家都在养同款 AI（甚至都叫同一个昵称），不要只靠“消息里出现昵称”判定好感。本项目已通过 `is_self=1` 真实同场窗口抽样 + 评估器防同类提示词把串扰压到最低。
3. **群聊与私聊记忆的边界控制（`includeOwnerPrivate`）**
   - 默认 `includeOwnerPrivate: false`（物理隔离，群聊完全看不到私聊记忆）。
   - 如果你希望角色在群里不要像“切了脑子失忆一样”，可在调用 `renderSpeakerPortraitHint` 时传 `includeOwnerPrivate: true`：系统会把最相关的至多 3 条主人私聊记忆加上 `[私聊·自判是否提及]` 标签送给角色，由角色自己判断在群里该不该说。
4. **Sleep 整理模型与向量检索配置**
   - **Sleep 模型**：推荐挂便宜快速的 Flash / Chat 模型（如 DeepSeek Flash / OpenAI 兼容直连或 DSH 托管会话）；若未配置 LLM，基础的 L0 记录、FTS5 检索、BM25 召回与 0-Token 规则整理依然可以正常运行。
   - **语义向量**：本机如装有 Ollama 并拉取了 `qwen3-embedding:0.6b`（`http://127.0.0.1:11434/api/embed`，1024 维，常驻显存仅约 1 GB、闲时 GPU 算力 0%），会自动启用语义向量混合召回；**没装 Ollama 时自动无缝降级为内置 256 维零依赖本地向量**，不报错。
5. **永不自动遗忘模式下的数据安全与备份**
   - 本项目已禁用 21/30 天自动删记忆，随着聊天增长 `state/memory-v2.sqlite` 会成为角色最珍贵的资产，**强烈建议定期冷备份整个 `state/` 目录**。
   - `.gitignore` 已默认忽略 `state/`、`*.sqlite*`、`config.json` 与 `.env`，**严禁**把包含真实聊天记录、群友 QQ 号或 API Key 的文件提交到公开仓库。

---

## 五、进阶架构参考：搭配「台账 + 本地向量库」组成三层完整记忆体系

在长期运行 AI 伴侣的实战中，**没有任何单一记忆机制能包打天下**。如果你正在使用 DSH（DeepSeek Harness）或自建多会话 Agent 框架，推荐把本仓库作为「**社交记忆层**」，与另外两套轻量机制物理分工、协同工作：

| 层次 | 推荐组件 | 核心职责（各管一摊，互不混写） | 检索方式与优势 |
| :--- | :--- | :--- | :--- |
| **第一层 · 社交与人际记忆** | **本仓库 (`DSH-Social-Memory`)** | 管「**认识谁、跟谁有多熟、群里聊过什么**」：群聊/私聊流水、群友立体画像、人物关系网、真实双向好感度、夜间 Sleep 沉淀 | SQLite FTS5 + BM25 + 向量混合召回；支持多群统一鱼脑与可视化管理 |
| **第二层 · 自我状态与原则账本** | **轻量 Markdown 台账（Ledger）**<br>推荐搭配：[`dsh-ledger-memory`](https://github.com/18477514055/dsh-ledger-memory)（MIT） | 管「**我现在是谁、手头记着哪些硬约定与近期主线**」：每轮记录最核心的活状态，过长时归档旧条只留指针 | 每次上下文压缩/重启后整份或按块重注，带压缩前逐字胶囊与按需回查，彻底避免长会话“越压越飘” |
| **第三层 · 长历史原话/日记联想** | **独立本地语义向量库（如 Ollama `qwen3-embedding:0.6b`）** | 管「**几周前聊过的长段原话、写过的日记与随记**」：把角色过往长文本按段切片建本地只读向量索引 | **长文档/跨周主题联想交给向量库**；**20~30 字精确短句原话交给全文检索/grep**，两者互补 |

**三条实战落地原则**：
1. **角色与开发者各自独立建账**：如果你一边维护工程、一边养 AI 伴侣，务必把“工程开发台账”与“角色个人记忆/向量库”物理隔离，绝不互相混写或让角色读到内部运维日志。
2. **检索尺子别用错**：语义向量库擅长跨话题、跨措辞的长文本联想（如找“上次聊冬天吃火锅那段”）；但如果要精确查某句 20 字原话或某个编号，请走 FTS5 / 关键词全扫。
3. **隐私数据物理留在本地**：三层记忆全部纯本地运行（SQLite + 本地 Markdown + 本地 Ollama），聊天原话与群友画像绝不上云，也绝不进入 Git 源码仓库。

---

## 六、作为模块嵌入你的 QQ / OneBot / DSH 机器人

```js
import { createHakimiMemoryRuntime } from './src/index.js';

const memory = createHakimiMemoryRuntime({
  rootDir: process.cwd(),
  stateDir: './state',
  getCfg: () => ({
    ownerQQ: '你的QQ号',
    voiceGuide: '',
    voiceExamples: [],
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

## 七、相比原版的重点修复与增强

- **修复跨 scope 私聊泄漏**：`sleep-llm.js` 强制 `freshSession: true`，避免 Sleep 整理复用上下文草稿导致私聊事实误写入群聊。
- **修复全员卡死 24 分**：开启 `autoBackgroundEval` 并在夜间 Sleep 接入自动 LLM 好感评估与跨群融合键 `mergeAllUserAffection`。
- **修复大群潜水路人虚高反超老熟人**：重构被动升温（未与本体互动封顶 8 分）与 `collectDirectBotInteractionBundle` 真实双向同场抽样 + 代码层防虚高护栏。
- **修复画像整理死锁与控制台截断**：新增 `listUnconsolidatedProfiles` 按发言量优先补齐空画像；列表优先展示已有真实画像的成员。
- **修复 `interaction_count` 恒为 0**：`recordEvent` 统一兼容 `atBot` 与 `isDirectToBot`，并自动识别私聊与 3 分钟内同场接话。
- **修复未整理消息被提前裁剪**：`raw_events` 裁剪新增 `memory_watermarks` 保护。
- **支持可配置第一人称记忆口吻**：新增 `voiceGuide` / `voiceExamples` 配置项，开箱即用且零改代码适配任意角色人设。
- **模块化存储架构解耦**：将原 311 KB 单文件 `src/memory-sqlite.js` 拆分为 `src/sqlite/` 下 11 个单一职责子模块（`utils` / `schema` / `identity` / `events-history` / `facts-embeddings` / `affection` / `profiles` / `retrieval` / `wiki-dlq` / `sleep` / `analytics-backfill`），保留原入口 100% 向后兼容。
- **零 LLM 高速混合检索与护栏升级**：支持长文档无损存储（`kind: 'document'` + `openVerbatim` 原文回读）、SQLite FTS5 `bm25()` 全历史召回不截断老记忆、英文轻词干、轻量 2-Hop 关系/别名桥接、显式序次/章节截断、全链路否定约束极性对齐、向量准入门控（抗窄锥坍缩与向量悖论）、CRAG-lite 分级门控（`strict` / `soft` / `off`）、`preserveDocOrder` 章节原序还原以及可选 `rerankFn` 回调钩子。

---

## 八、开源自测基准成绩（AgentSoul Unified Benchmark v4.0 · 零 LLM Layer-1）

在冻结语料（`seed=42 / 20261217`、零 LLM 调用、零源码特化硬编码）下，本仓库内置 `T1–T13` 护栏单测 **`13/13 PASS`**、30 题社交记忆评测 **`30/30 (100.0% / MRR 1.000 / 隐私泄漏 0.0%)`**，并在 AgentSoul v4.0 六赛道上取得如下自测成绩（按 `agentsoul.ink` Layer-1 五维公式 `mean((T1+T2+T5)/3, T3_MechAcc, (T4_R5+T4_StaleSup+T4_NegTop1)/3, T4_AbsRec, (T6_54Q+T6_WholePaper)/2)` 核算，严格物理分轨披露）：

| 赛道 / 维度 | 纯词法（0 向量 · 零外部依赖） | 混合检索（本地 CPU `qwen3-embedding:0.6b` 1024d） |
| :--- | :---: | :---: |
| **T1 · LongMemEval_S (48Q)** | R@5 **79.13%** / Hit@5 90.00% / MRR 87.50% | R@5 **79.96%** / Hit@5 90.00% / MRR 87.50% |
| **T2 · LoCoMo-10 Core (120Q)** | Core R@5 **73.61%** / Hit@5 78.33% / MRR 65.54% | Core R@5 **76.32%** / Hit@5 80.83% / MRR 65.00% |
| **T3 · CN-CausalChain (208Q)** | EvRec **72.60%** / MechAcc **26.92%** | EvRec **80.29%** / MechAcc **29.33%** |
| **T4 · Local-Governance (80Q)** | R@5 **96.88%** / Stale 93.75% / Neg **100%** / Abs **100%** (`6.9ms`) | R@5 **100%** / Stale **100%** / Neg **100%** / Abs **100%** / MRR **92.32%** (`3.9ms`) |
| **T5 · BEAM 100K (80Q)** | R@8 **56.99%** / Hit@8 69.44% | R@8 **56.18%** / Hit@8 70.83% / MRR 48.01% |
| **T6 · Paper-Reconstruct (54Q + WholePaper)** | 54Q **75.93%** / WholePaper **91.92%** (Cov 100%, 污染 0%) | 54Q **75.93%** (`8.3ms`) / WholePaper **91.92%** |
| **Layer-1 五维确定性总分** | **75.53%**（中位 P95 `~16ms`） | **76.82%**（中位 P95 `~27ms`） |

> 披露说明：以上混合轨嵌入模型为本机 Ollama CPU-only `qwen3-embedding:0.6b (1024d)`，与 AgentSoul Shared-BGE (`bge-small-zh-v1.5 512d`) 严格分轨；纯词法轨为 100% 零向量、零外部依赖原生实测。

---

## 九、协议、禁止条款与上游致谢

本项目采用与上游完全一致的 **[`PolyForm Noncommercial License 1.0.0`](./LICENSE)**（仅限个人/非商业用途；修改与再分发时须保留原许可协议与 `Required Notice`）：

- **Required Notice**: `Copyright 2026 Derpyu520 and qq-bridge contributors`
- **衍生与致谢**：
  - 衍生自 [`LeisureLake/agy-hakimipara`](https://github.com/LeisureLake/agy-hakimipara)（PolyForm Noncommercial License 1.0.0）
  - 桥接架构沿革自 `Derpyu520/qq-bridge`（MIT）
  - 六级好感度与防崩阻尼理念参考 [`feiyunming/maibot-affection-system`](https://github.com/feiyunming/maibot-affection-system)（MIT）
- **🚫 禁止 Anthropic / Claude 附加声明**：针对本仓库的新增原创代码与文档，明确禁止 **Anthropic、Claude、Claude Code、Claude API** 及任何 Claude 系模型/工具接入、运行、抓取或训练；运行时 `src/sleep-llm.js` 亦会自动屏蔽并拒绝调用任何 `claude` / `anthropic` 提供商与模型。
