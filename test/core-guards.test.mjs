/**
 * DSH-Social-Memory · 零依赖核心护栏回归测试 (test/core-guards.test.mjs)
 *
 * 运行：node --test test/*.test.mjs  或  npm test
 * 全程使用临时目录与 100% 虚构测试数据，结束后自动销毁。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  MEMORY_SCHEMA_VERSION,
  buildCjkFtsTerms,
  filterEventsWithAntiFeedbackFirewall,
  passesMemoryQualityGate,
  cosineSimilarity,
  extractMemberFactsFromTexts,
  sanitizeDisplayName,
  createSqliteMemoryEngine,
} from '../src/memory-sqlite.js';
import { createSleepLlmClient, buildFirstPersonVoiceGuide } from '../src/sleep-llm.js';
import { createHakimiMemoryRuntime } from '../src/index.js';
import { runColdBackup } from '../scripts/backup-memory.mjs';

function makeTempDir(prefix = 'dsh-social-mem-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('T1: 大群围观水群路人被动升温封顶 8 分且 interaction_count 保持为 0', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const baseTs = Date.now() - 3600_000;
    for (let i = 0; i < 30; i += 1) {
      engine.recordEvent({
        scope: 'group:200001',
        groupId: '200001',
        userId: '20000099',
        nickname: '潜水围观路人',
        text: `哈哈第 ${i + 1} 条水群消息，我在跟别的群友聊游戏`,
        isSelf: false,
        atBot: false,
        isDirectToBot: false,
        ts: baseTs + i * 60_000,
      });
    }
    const profiles = engine.listProfiles({ groupId: '200001', limit: 20 });
    const lurker = profiles.find((p) => String(p.userId) === '20000099');
    assert.ok(lurker, '应生成路人基础档案');
    assert.ok(Number(lurker.affinity) <= 8, `纯围观路人好感不应超过 8，实际=${lurker.affinity}`);
    assert.equal(Number(lurker.interactionCount || 0), 0, '未与机器人直接互动时 interactionCount 必须为 0');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T2: 真实双向互动累计 interactionCount 且 collectDirectBotInteractionBundle 仅抽样同场对话', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const baseTs = Date.now() - 1800_000;
    // 无关路人水群噪音
    for (let i = 0; i < 8; i += 1) {
      engine.recordEvent({
        scope: 'group:200001',
        groupId: '200001',
        userId: '20000088',
        nickname: '闲聊甲',
        text: `无关水群噪音 ${i}`,
        isSelf: false,
        ts: baseTs + i * 1000,
      });
    }
    // 熟人直接 @ 机器人互动 + 机器人回复
    engine.recordEvent({
      scope: 'group:200001',
      groupId: '200001',
      userId: '20000002',
      nickname: '熟人小蓝',
      text: '今天写 SQLite 索引顺手多了，你觉得呢？',
      isSelf: false,
      atBot: true,
      ts: baseTs + 600_000,
    });
    engine.recordEvent({
      scope: 'group:200001',
      groupId: '200001',
      userId: '99999999',
      nickname: 'AI伙伴',
      text: '不错呀，记得给 FTS5 建好触发器同步！',
      isSelf: true,
      ts: baseTs + 605_000,
    });
    engine.recordEvent({
      scope: 'group:200001',
      groupId: '200001',
      userId: '20000002',
      nickname: '熟人小蓝',
      text: '已经建好了，查询毫秒级返回！',
      isSelf: false,
      atBot: false,
      ts: baseTs + 620_000, // 3 分钟内同场接话
    });

    const prof = engine.listProfiles({ groupId: '200001', limit: 20 }).find((p) => String(p.userId) === '20000002');
    assert.ok(prof, '应存在熟人小蓝档案');
    assert.ok(Number(prof.interactionCount || 0) >= 2, `直接互动+3分钟同场接话应累计互动次数>=2，实际=${prof.interactionCount}`);

    const bundle = engine.collectDirectBotInteractionBundle({
      groupId: '200001',
      userId: '20000002',
      limit: 10,
    });
    assert.ok(bundle, '应返回同场互动抽样包');
    const serialized = JSON.stringify(bundle);
    assert.ok(serialized.includes('SQLite 索引'), '同场抽样应包含直接对话内容');
    assert.ok(!serialized.includes('无关水群噪音 0'), '同场抽样不应被遥远的无关水群污染');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T3: 跨 scope 零串线 + noInject 绝对隐身 + includeOwnerPrivate 软边界标签', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    engine.addFact({
      scope: 'private:10000001',
      ownerUid: '10000001',
      visibility: 'private',
      category: '秘密',
      content: '主人私聊交代：周末准备偷偷给猫买一个猫爬架。',
      importance: 5,
    });
    engine.addFact({
      scope: 'group:200001',
      visibility: 'public',
      category: '群内事件',
      content: '自习室约定每周五晚八点一起刷算法题。',
      importance: 4,
    });
    engine.addFact({
      scope: 'group:200001',
      visibility: 'public',
      noInject: true,
      category: '内部标记',
      content: '内部静默调试标记_NO_INJECT_TOKEN_991',
      importance: 5,
    });

    // 1) includeOwnerPrivate=false：群聊严格看不到私聊秘密，也不得出现 noInject
    const strictGroupBlock = engine.buildPromptInjection({
      scope: 'group:200001',
      query: '猫爬架 算法题 NO_INJECT_TOKEN_991',
      speakerId: '20000002',
      includeOwnerPrivate: false,
      maxChars: 1200,
    });
    assert.ok(!strictGroupBlock.includes('猫爬架'), '关闭 includeOwnerPrivate 时群聊绝不可泄露主人私聊记忆');
    assert.ok(!strictGroupBlock.includes('NO_INJECT_TOKEN_991'), 'noInject 记忆绝不可注入上下文');
    assert.ok(strictGroupBlock.includes('刷算法题'), '本群公开记忆应被正常召回');

    // 2) includeOwnerPrivate=true：允许带入主人私聊记忆，但必须显式带 [私聊·自判是否提及] 软边界标签
    const softGroupBlock = engine.buildPromptInjection({
      scope: 'group:200001',
      query: '猫爬架',
      speakerId: '10000001',
      includeOwnerPrivate: true,
      maxChars: 1200,
    });
    assert.ok(softGroupBlock.includes('猫爬架'), '开启 includeOwnerPrivate 时应能召回相关主人私聊记忆');
    assert.ok(softGroupBlock.includes('私聊·自判是否提及'), '带入群聊的主人私聊记忆必须携带软边界提示标签');

    // 3) 群 A 记忆不串入群 B
    const groupBBlock = engine.buildPromptInjection({
      scope: 'group:200002',
      query: '刷算法题',
      speakerId: '20000005',
      includeOwnerPrivate: false,
      maxChars: 1200,
    });
    assert.ok(!groupBBlock.includes('刷算法题'), '群 200001 的专属记忆不应串入群 200002');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T4: 高好感负向防崩阻尼、锁定保护与跨群好感融合', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    // 1) 高好感（60 亲密）遇到负向扣分应触发阻尼衰减
    engine.setMemberAffection({
      groupId: '200001',
      userId: '20000003',
      nickname: '老铁小绿',
      affinity: 60,
      reason: '测试初始化亲密关系',
    });
    const dropRes = engine.applyAffectionDelta({
      groupId: '200001',
      userId: '20000003',
      delta: -10,
      reason: '偶发小摩擦',
      source: 'llm',
    });
    assert.ok(dropRes.ok, 'applyAffectionDelta 应成功');
    assert.equal(dropRes.damped, true, '高好感负向扣分必须标记 damped=true');
    assert.ok(dropRes.afterScore > 50, `高好感 60 扣 -10 应触发阻尼，扣后应 > 50，实际=${dropRes.afterScore}`);

    // 2) 锁定成员拒绝任何 LLM 动态改分
    engine.setMemberAffection({
      groupId: '200001',
      userId: '10000001',
      nickname: '主人',
      affinity: 95,
      locked: true,
      reason: '主人锁定保护',
    });
    const lockedRes = engine.applyAffectionDelta({
      groupId: '200001',
      userId: '10000001',
      delta: -20,
      reason: '尝试扣分',
      source: 'llm',
    });
    assert.equal(lockedRes.skipped || !lockedRes.ok || lockedRes.afterScore === 95, true, '已锁定成员不应被 LLM 扣分');
    const ownerProf = engine.listProfiles({ groupId: '200001', limit: 20 }).find((p) => String(p.userId) === '10000001');
    assert.equal(Number(ownerProf.affinity), 95, '锁定成员分数必须保持 95 不变');

    // 3) 跨群融合：同一群友在群 A 已有 45 分，在群 B 出现或存在旧分裂记录时应自动统一不分裂
    engine.setMemberAffection({ groupId: '200001', userId: '20000004', nickname: '跨群好友', affinity: 45 });
    engine.recordEvent({
      scope: 'group:200002',
      groupId: '200002',
      userId: '20000004',
      nickname: '跨群好友',
      text: '我也进这个新群啦',
      isSelf: false,
      atBot: true,
    });
    engine.mergeAllUsersAffectionNow();
    const g1 = engine.listProfiles({ groupId: '200001', limit: 20 }).find((p) => String(p.userId) === '20000004');
    const g2 = engine.listProfiles({ groupId: '200002', limit: 20 }).find((p) => String(p.userId) === '20000004');
    assert.equal(Number(g1.affinity), Number(g2.affinity), '跨群融合后同一用户在两群的好感分应保持一致');
    assert.ok(Number(g2.affinity) >= 45, `融合后应保留更高真实关系分 >=45，实际=${g2.affinity}`);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T5: 永不自动遗忘与 raw_events 水位线防误删保护', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const oldTs = Date.now() - 45 * 24 * 3600_000; // 45 天前的老记忆
    engine.addFact({
      scope: 'global',
      category: '重要约定',
      content: '四十五天前定下的永不遗忘测试约定。',
      importance: 2,
      nowMs: oldTs,
    });
    const startTs = Date.now() - 300_000;
    for (let i = 1; i <= 240; i += 1) {
      engine.recordEvent({
        scope: 'group:200001',
        groupId: '200001',
        userId: '20000002',
        nickname: '熟人小蓝',
        text: `测试事件流消息_${i}`,
        isSelf: false,
        atBot: false,
        ts: startTs + i * 1000,
      });
    }
    // 设水位线为第 10 条：第 1~10 条已整理允许裁剪，第 11~240 条尚未整理绝不能被裁掉
    assert.equal(engine.setWatermark('group:200001', { lastEventId: 10 }), true, 'setWatermark 应返回 true');
    engine.runSleepConsolidation({ nowMs: Date.now(), maxRawEvents: 200 });

    const hits = engine.recall({ scope: 'global', query: '永不遗忘测试约定', limit: 5 });
    assert.ok(hits.some((f) => String(f.content).includes('永不遗忘测试约定')), '超过 30 天的老事实绝不能被自动遗忘淘汰');

    const ro = new DatabaseSync(engine.dbPath, { readOnly: true });
    try {
      const remaining = Number(ro.prepare("SELECT COUNT(*) AS c FROM raw_events WHERE scope = 'group:200001'").get()?.c || 0);
      const minId = Number(ro.prepare("SELECT MIN(id) AS m FROM raw_events WHERE scope = 'group:200001'").get()?.m || 0);
      assert.equal(remaining, 230, `仅水位线 <=10 的 10 条可裁，未整理的 230 条必须全保留，实际=${remaining}`);
      assert.equal(minId, 11, `最小保留事件 ID 应为 11，实际=${minId}`);
    } finally {
      ro.close();
    }
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T6: 禁止 Anthropic / Claude 模型调用拦截与第一人称口吻可配置', async () => {
  const dir = makeTempDir();
  const client = createSleepLlmClient({
    stateFile: path.join(dir, 'sleep-model.json'),
    getBridgeCfg: () => ({}),
    getRoleName: () => '小星',
    getOwnerCallName: () => '搭档',
  });
  try {
    // 1) Claude / Anthropic 硬拦截
    await assert.rejects(
      () => client.chatJson({
        systemPrompt: 'test',
        userPrompt: 'test',
        override: { provider: 'anthropic', model: 'claude-3-7-sonnet', enabled: true },
        allowFallback: false,
      }),
      /Anthropic \/ Claude/,
      '调用 Anthropic/Claude 模型必须抛出明确拒绝错误'
    );

    // 2) 默认第一人称口吻必须禁止报告腔
    const defaultGuide = buildFirstPersonVoiceGuide('10000001', '搭档', '小星');
    assert.ok(defaultGuide.includes('第一人称'), '默认口吻应强调第一人称');
    assert.ok(defaultGuide.includes('严禁第三方档案腔'), '默认口吻应明确禁止第三方档案腔');

    // 3) 自定义口吻与示范句零代码覆盖
    const customGuide = buildFirstPersonVoiceGuide(
      '10000001',
      '搭档',
      '小星',
      '嘴硬心软的傲娇笔记风格，每条不超过 40 字。',
      ['哼，他今天总算记得早睡了。']
    );
    assert.ok(customGuide.includes('嘴硬心软的傲娇笔记风格'), '自定义 voiceGuide 应生效');
    assert.ok(customGuide.includes('他今天总算记得早睡了'), '自定义 voiceExamples 应生效');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T7: 热备份工具 (createHotBackup + scripts/backup-memory.mjs) 完整性校验与滚动保留', () => {
  const dir = makeTempDir();
  const runtime = createHakimiMemoryRuntime({
    rootDir: dir,
    stateDir: dir,
    getCfg: () => ({ ownerQQ: '10000001' }),
    getRoleName: () => '测试伙伴',
    getOwnerCallName: () => '主人',
  });
  try {
    runtime.sqliteMemory.addFact({
      scope: 'global',
      category: '备份验测',
      content: '热备一致性校验事实_BACKUP_OK_7788',
      importance: 4,
    });
    const hot = runtime.sqliteMemory.createHotBackup({ reason: 'unit_test', maxBackups: 3 });
    assert.equal(hot.ok, true, 'createHotBackup 应成功');
    assert.ok(fs.existsSync(hot.backupPath), '热备文件应落盘存在');

    const cliRes = runColdBackup({ stateDir: dir, keep: 2 });
    assert.equal(cliRes.ok, true, 'CLI 冷备应成功');
    assert.equal(cliRes.integrity, 'ok', 'PRAGMA integrity_check 必须为 ok');
    assert.ok(cliRes.counts.memory_facts >= 1, '备份库中应包含刚才写入的事实');

    const ro = new DatabaseSync(cliRes.backupPath, { readOnly: true });
    try {
      const row = ro.prepare("SELECT content FROM memory_facts WHERE content LIKE '%BACKUP_OK_7788%'").get();
      assert.ok(row?.content, '冷备快照应完整可读出最新写入的记忆');
    } finally {
      ro.close();
    }
  } finally {
    runtime.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T8: 模块化拆分兼容验收（src/sqlite/* 11 大子域与全部导出接口端到端打通）', async () => {
  assert.equal(MEMORY_SCHEMA_VERSION, 3);
  assert.ok(buildCjkFtsTerms('深夜自习室 SQLite 索引').includes('自习'));
  assert.equal(passesMemoryQualityGate('这是一条合法且完整的长期事实测试内容'), true);
  assert.equal(passesMemoryQualityGate('哈哈'), false);
  assert.ok(cosineSimilarity([1, 0], [1, 0]) > 0.99);
  assert.equal(sanitizeDisplayName('  测试群友\u0000  '), '测试群友');
  const fw = filterEventsWithAntiFeedbackFirewall([{ text: '普通消息', isSelf: false }]);
  assert.ok(Array.isArray(fw.events) && fw.events.length === 1);
  assert.ok(Array.isArray(extractMemberFactsFromTexts(['我喜欢喝冰美式和写代码'])));

  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const baseTs = Date.now() - 600_000;
    // identity + affection config
    const affCfg = engine.getAffectionConfig();
    assert.equal(typeof affCfg.enabled, 'boolean', 'getAffectionConfig 应返回有效配置');
    const updatedCfg = engine.setAffectionConfig({ maxStepGain: 30 });
    assert.equal(updatedCfg.maxStepGain, 30, 'setAffectionConfig 应更新配置并返回副本');

    // events-history
    engine.recordEvent({
      scope: 'group:300001',
      groupId: '300001',
      userId: '30000002',
      nickname: '模块测试员',
      text: '今天把 311KB 单文件拆成了清晰的子模块，检索超顺手！',
      isSelf: false,
      atBot: true,
      ts: baseTs,
    });
    const histSearch = engine.searchHistory({ scope: 'group:300001', query: '子模块', limit: 5 });
    assert.ok(histSearch.ok && histSearch.items.length >= 1, 'searchHistory 应命中刚写入的消息');
    const histCtx = engine.getHistoryContext({ scope: 'group:300001', eventId: histSearch.items[0].id, before: 2, after: 2 });
    assert.ok(histCtx.ok && histCtx.items.length >= 1, 'getHistoryContext 应返回上下文窗口');
    const histPage = engine.listHistoryPage({ scope: 'group:300001', limit: 10 });
    assert.ok(histPage.ok && histPage.items.length >= 1, 'listHistoryPage 应返回分页消息');

    // facts-embeddings + retrieval
    const f1 = engine.addFact({
      scope: 'group:300001',
      category: '架构',
      content: '核心存储引擎按职责拆分为 src/sqlite/ 下 11 个子模块。',
      importance: 4,
    });
    assert.ok(f1.ok && f1.id > 0, 'addFact 应成功');
    const embOk = engine.upsertFactEmbedding({ factId: f1.id, model: 'test-vec', vector: [0.6, 0.8, 0, 0] });
    assert.equal(embOk, true, 'upsertFactEmbedding 应成功');
    const embStats = engine.getEmbeddingStats('test-vec');
    assert.ok(embStats.embeddedFacts >= 1, 'getEmbeddingStats 应统计已嵌入事实');
    const explained = engine.explainRecall({ scope: 'group:300001', query: '子模块', limit: 5 });
    assert.ok(explained.ok && Array.isArray(explained.selected) && explained.selected.length >= 1, 'explainRecall 应返回候选打分明细');
    const asyncHits = await engine.recallAsync({
      scope: 'group:300001',
      query: '子模块',
      limit: 5,
      embedFn: async () => [0.6, 0.8, 0, 0],
    });
    assert.ok(asyncHits.length >= 1, 'recallAsync 应返回混合召回结果');

    // profiles + relations + group memory + consolidation
    const relRes = engine.upsertRelation({
      scope: 'group:300001',
      ownerUid: '10000001',
      targetUid: '30000002',
      targetName: '模块测试员',
      relation: '代码搭子',
      note: '一起做架构重构',
    });
    assert.ok(relRes.ok, 'upsertRelation 应成功');
    assert.equal(engine.saveGroupMemory({ scope: 'group:300001', summary: '测试群专注于零依赖重构。' }), true);
    const gDetail = engine.getGroupDetail('group:300001');
    assert.ok(gDetail.ok && gDetail.summary.includes('零依赖重构'), 'getGroupDetail 应返回群记忆');
    const mDetail = engine.getMemberDetail({ groupId: '300001', userId: '30000002' });
    assert.ok(mDetail.ok && mDetail.profile, 'getMemberDetail 应返回成员立体画像');
    const bundle = engine.collectMemberContextBundle({ groupId: '300001', userId: '30000002', limit: 10 });
    assert.ok(bundle && Array.isArray(bundle.ownEvents), 'collectMemberContextBundle 应成功');
    const cons = engine.consolidateMember({ groupId: '300001', userId: '30000002' });
    assert.ok(cons && cons.ok, 'consolidateMember 本地规则整理应成功');

    // wiki-dlq + watermarks + conflicts
    const wikiBuilt = engine.rebuildWikiPages({ maxPages: 10 });
    assert.ok(typeof wikiBuilt === 'number' && wikiBuilt >= 0, 'rebuildWikiPages 应返回生成页数');
    const wikiList = engine.listWikiPages({ scope: 'group:300001', limit: 10 });
    assert.ok(Array.isArray(wikiList), 'listWikiPages 应返回数组');
    const dlqEnq = engine.enqueueDlq({ taskType: 'sleep_scope', scope: 'group:300001', error: 'unit_test_dlq' });
    assert.ok(dlqEnq.ok && dlqEnq.id > 0, 'enqueueDlq 应成功');
    assert.ok(engine.getDlqStats().pending >= 1, 'getDlqStats 应计入待重放任务');
    assert.equal(engine.discardDlqItem(dlqEnq.id), true, 'discardDlqItem 应成功');
    assert.ok(Array.isArray(engine.listWatermarks({ limit: 10 })), 'listWatermarks 应返回数组');
    assert.ok(Array.isArray(engine.listConflicts({ limit: 10 })), 'listConflicts 应返回数组');

    // analytics-backfill + sleep flushBacklog
    const ov = engine.getOverview({ groupId: '300001', scope: 'group:300001' });
    assert.ok(ov && ov.ok && ov.counts && ov.counts.l1 >= 1, 'getOverview 应返回完整统计');
    const arc = engine.getArchiveIndex({ scope: 'group:300001' });
    assert.ok(arc && typeof arc === 'object', 'getArchiveIndex 应返回归档索引');
    const graph = engine.getStarMapGraph({ groupId: '300001', scope: 'group:300001' });
    assert.ok(graph && Array.isArray(graph.nodes) && Array.isArray(graph.edges), 'getStarMapGraph 应返回节点与边');
    const bf = engine.backfillFromSocialV2({
      'group:300002': {
        recentMessages: [{ sender: '回填路人', userId: '30000099', text: '测试回填消息', isSelf: false }],
        activeTopics: [{ text: '旧版迁移兼容主题' }],
      },
    });
    assert.ok(bf && typeof bf === 'object', 'backfillFromSocialV2 应正常运行');
    const fb = engine.flushBacklog();
    assert.ok(fb && typeof fb === 'object', 'flushBacklog 应正常运行');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T9: 向量准入门控（抗向量悖论、窄锥无答案拒答、OOV 语义挽救与 includeNoInject 置顶隔离）', async () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    // 构造 8 条记忆（含 1 条 ★5 置顶核心）+ 模拟中文嵌入模型窄锥空间（任意不相关句余弦相似度均落在 0.47~0.54）
    const makeNarrowConeVec = (simToAxis0, extraAxis = 1) => {
      const v = new Array(8).fill(0);
      v[0] = simToAxis0;
      v[extraAxis] = Math.sqrt(Math.max(0, 1 - simToAxis0 * simToAxis0));
      return v;
    };
    const factsData = [
      { content: '群规核心置顶：每周五晚八点一起复盘项目进度。', importance: 5, vec: makeNarrowConeVec(0.51, 1) },
      { content: '阿辰写代码一定要配一杯无糖冰美式，不然会犯困。', importance: 4, vec: makeNarrowConeVec(0.50, 2) },
      { content: '小橘对芒果严重过敏，下午茶绝不能点杨枝甘露。', importance: 4, vec: makeNarrowConeVec(0.52, 3) },
      { content: '林深家养了一只叫煤球的纯黑英短猫，最爱踩键盘。', importance: 4, vec: makeNarrowConeVec(0.49, 4) },
      { content: '北风最近迷上手冲耶加雪菲咖啡，还买了磨豆机。', importance: 3, vec: makeNarrowConeVec(0.48, 5) },
      { content: '团子睡前必听久石让的钢琴曲助眠。', importance: 3, vec: makeNarrowConeVec(0.47, 6) },
      { content: '昨天下午下了一阵太阳雨，彩虹挂了十分钟。', importance: 2, vec: makeNarrowConeVec(0.53, 7) },
      { content: '群友讨论过机械键盘红轴和茶轴哪个更适合深夜打字。', importance: 2, vec: makeNarrowConeVec(0.54, 1) },
    ];
    const ids = [];
    for (const item of factsData) {
      const res = engine.addFact({
        scope: 'group:400001',
        category: '测试',
        content: item.content,
        importance: item.importance,
      });
      assert.ok(res.ok && res.id > 0);
      engine.upsertFactEmbedding({ factId: res.id, model: 'mock-cone', vector: item.vec });
      ids.push(res.id);
    }

    // 1) 无答案题 + 窄锥高底噪（所有文档 sim 在 0.47~0.54、对比度 < 0.06）：
    //    includeNoInject=true 时必须干净拒答返回 []，且不夹带 ★5 置顶
    const tAbstain = {};
    const abstainHits = await engine.recallAsync({
      scope: 'group:400001',
      query: '翡翠岛埋藏的五百枚金币在哪',
      limit: 5,
      includeNoInject: true,
      timing: tAbstain,
      embedFn: async () => [1, 0, 0, 0, 0, 0, 0, 0],
    });
    assert.equal(abstainHits.length, 0, `窄锥无答案题应严格拒答返回 []，实际返回 ${abstainHits.length} 条`);
    assert.equal(tAbstain.vectorAdmitted, false, '低对比度窄锥底噪应被向量准入门控拦截');

    // 2) 词法精准命中 1 条 + 向量侧仍是平底噪（向量悖论场景）：
    //    必须仅返回词法命中的 1 条，绝不能用低对比度向量噪声填满剩余 limit 槽位
    const tParadox = {};
    const lexicalOnlyHits = await engine.recallAsync({
      scope: 'group:400001',
      query: '煤球纯黑英短猫',
      limit: 5,
      includeNoInject: true,
      timing: tParadox,
      embedFn: async () => [1, 0, 0, 0, 0, 0, 0, 0],
    });
    assert.equal(lexicalOnlyHits.length, 1, `词法精准命中 1 条且向量无区分度时不应塞入噪声，实际=${lexicalOnlyHits.length}`);
    assert.ok(lexicalOnlyHits[0].content.includes('煤球'), '唯一命中应是词法精确命中的英短猫事实');
    assert.equal(tParadox.vectorAdmitted, false, '无区分度向量通道应被门控屏蔽，零稀释');

    // 3) 真正语义同义 OOV 挽救（词法零重合，但目标文档在 axis 3 上有尖峰相似度 ~0.88，其余背景 ~0.35）：
    //    必须精准救出目标 1 条，且其余 7 条背景噪声全部被 rowFloor 挡在门外
    const oovQueryVec = [0.60, 0, 0, 0.80, 0, 0, 0, 0];
    // 计算：小橘(vec=[0.52,0,0,0.854]) dot oovQueryVec ≈ 0.995；其余文档 dot ≈ 0.30~0.32
    const tOov = {};
    const oovHits = await engine.recallAsync({
      scope: 'group:400001',
      query: '热带水果禁忌排查',
      limit: 5,
      includeNoInject: true,
      timing: tOov,
      embedFn: async () => oovQueryVec,
    });
    assert.equal(oovHits.length, 1, `OOV 语义尖峰应仅救出真正高相关 1 条，不混入 7 条底噪，实际=${oovHits.length}`);
    assert.ok(oovHits[0].content.includes('芒果严重过敏'), 'OOV 语义挽救应精准命中芒果过敏事实');
    assert.equal(tOov.vectorAdmitted, true, '高相似度高对比度尖峰应通过向量准入门控');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T10: 精确复合符号优先、否定约束极性对齐与多锚点 OOV 词法拒答', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const baseTs = Date.now() - 3600_000;
    const seed = [
      { content: '发布说明 v2.5.0：版本发布说明重点整理配置加载流程，完成常规迁移修复。', ts: baseTs + 10_000 },
      { content: '发布说明 v2.6.1：修复向量分库双写漂移并收紧热更新回退判定。', ts: baseTs },
      { content: '启动流程建议自动开启后台同步模块以加快预热速度。', ts: baseTs + 20_000 },
      { content: '启动流程严禁不要自动开启后台同步模块，防止端口抢占与脏写。', ts: baseTs + 15_000 },
      { content: '排查杂记：常规配置修改与系统状态记录保存在本地目录。', ts: baseTs + 25_000 },
      { content: '集群巡检记录：网络抖动偶发导致连接超时，重试一次后恢复。', ts: baseTs + 30_000 },
    ];
    for (const s of seed) {
      engine.addFact({ scope: 'group:400002', category: '技术', content: s.content, importance: 3, nowMs: s.ts });
    }

    // 1) 复合版本号符号 v2.6.1 必须压过更新时间戳的 v2.5.0 干扰项排第 1
    const symHits = engine.recall({ scope: 'group:400002', query: '版本 v2.6.1 发布说明重点修复了什么？', limit: 5, includeNoInject: true });
    assert.ok(symHits.length >= 1 && symHits[0].content.includes('v2.6.1'), `精确符号 v2.6.1 应排 Top1，实际=${symHits[0]?.content}`);

    // 2) 否定约束查询必须优先命中同极性否定事实而非肯定陈述
    const negHits = engine.recall({ scope: 'group:400002', query: '启动流程中不要自动开启后台同步模块的原因是什么？', limit: 5, includeNoInject: true });
    assert.ok(negHits.length >= 1 && negHits[0].content.includes('严禁不要自动开启'), `否定约束应排 Top1，实际=${negHits[0]?.content}`);

    // 3) 含多专有 OOV 锚点（Kafka / Rebalance、Terraform / DynamoDB）的无答案查询必须干净拒答返回 []
    const oov1 = engine.recall({ scope: 'group:400002', query: 'Kafka 消费者组反复 Rebalance 的配置优化建议是什么？', limit: 5, includeNoInject: true });
    const oov2 = engine.recall({ scope: 'group:400002', query: 'Terraform 状态锁 DynamoDB 残留记录怎么强制解锁？', limit: 5, includeNoInject: true });
    assert.equal(oov1.length, 0, `OOV 多锚点查询 Kafka/Rebalance 应干净拒答，实际返回 ${oov1.length} 条`);
    assert.equal(oov2.length, 0, `OOV 多锚点查询 Terraform/DynamoDB 应干净拒答，实际返回 ${oov2.length} 条`);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T11: 长文档无损存储与 openVerbatim、英文词干、2-Hop 桥接、时点截断与 CRAG-lite 错归拒答', async () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    // 1) 长文档无损整段写入（>500 字）+ openVerbatim 指针回读
    const longBody = ('LongMemEval (2410.10813v2) benchmark overview: ' + 'detailed dialogue session record about camping and hobbies in Seattle. '.repeat(22)).trim();
    assert.ok(longBody.length > 1200);
    const longRes = engine.addFact({ scope: 'group:400003', kind: 'document', category: 'doc', content: longBody, importance: 3 });
    assert.ok(longRes.ok && longRes.id > 0, 'kind=document 长文档应允许 >500 字整段入库');
    const verbatim = engine.openVerbatim({ factIds: [longRes.id] });
    assert.equal(verbatim.ok, true);
    assert.equal(verbatim.facts.length, 1);
    assert.equal(verbatim.facts[0].content, longBody, 'openVerbatim 必须零截断返回完整原文');

    // 2) 英文词干归一：camped / hobby 命中 camping / hobbies
    const stemHits = engine.recall({ scope: 'group:400003', query: 'What hobby camped Seattle?', limit: 5, includeNoInject: true });
    assert.ok(stemHits.some((h) => h.id === longRes.id), '英文轻词干应让 hobby/camped 稳定命中 hobbies/camping');

    // 3) 2-Hop 桥接跳查：代号「星澜网关」 -> PulseGateway -> 1200 QPS
    engine.addFact({ scope: 'group:400003', category: '映射', content: '内部代号「星澜网关」对应后端组件 PulseGateway，负责入口鉴权。', importance: 3 });
    engine.addFact({ scope: 'group:400003', category: '参数', content: 'PulseGateway 生产环境接口限流阈值设定为 1200 QPS。', importance: 3 });
    const hopHits = engine.recall({ scope: 'group:400003', query: '代号“星澜网关”的接口限流阈值是多少？', limit: 5, includeNoInject: true });
    assert.ok(hopHits.some((h) => h.content.includes('1200 QPS')), `2-Hop 应经由 PulseGateway 召回限流阈值，实际=${hopHits.map((x) => x.content).join(' | ')}`);

    // 4) 显式时点/序次截断：截至第 2 次提交绝不能被第 3 次提交覆盖
    engine.addFact({ scope: 'group:400004', category: '状态', factKey: 'docA#1', eventDate: 'seq:1', content: '第1次提交：网关端口首次确立为 8080。', importance: 3 });
    engine.addFact({ scope: 'group:400004', category: '状态', factKey: 'docA#2', eventDate: 'seq:2', content: '第2次提交：网关端口调整为 7310。', importance: 3 });
    engine.addFact({ scope: 'group:400004', category: '状态', factKey: 'docA#3', eventDate: 'seq:3', content: '第3次提交：网关端口调整为 9000。', importance: 3 });
    const seqHits = engine.recall({ scope: 'group:400004', query: '截至第 2 次提交，网关端口是多少？', limit: 5, includeNoInject: true });
    assert.ok(seqHits.some((h) => h.content.includes('7310')), '时点查询应命中第 2 次提交 7310');
    assert.ok(!seqHits.some((h) => h.content.includes('9000')), '截至第 2 次提交绝不能混入未来第 3 次提交 9000');

    // 5) CRAG-lite 跨实体错归 & 虚构专有锚点拒答（纯词法与混合均应严格返回 []）
    const paperScope = 'group:400005';
    const pDocs = [
      '[Paper: LongMemEval (2410.10813v2)] Section 1 Introduction to LongMemEval benchmark.',
      '[Paper: LongMemEval (2410.10813v2)] Section 2 Evaluation metrics for chat memory.',
      '[Paper: LongMemEval (2410.10813v2)] Section 3 Ablation results on LongMemEval.',
      '[Paper: HippoRAG (2405.14831v2)] Uses OpenIE knowledge graph and Personalized PageRank (PPR) teleportation.',
      '[Paper: HippoRAG (2405.14831v2)] Reports Recall@5 on MuSiQue and HotpotQA using IRCoT.',
    ];
    for (const txt of pDocs) {
      const r = engine.addFact({ scope: paperScope, kind: 'document', content: txt, importance: 3 });
      engine.upsertFactEmbedding({ factId: r.id, model: 'mock', vector: [0.9, 0.1, 0, 0] });
    }
    const misAttrLex = engine.recall({
      scope: paperScope,
      query: 'In LongMemEval (2410.10813v2), what Personalized PageRank (PPR) factor is used over OpenIE triples?',
      limit: 5,
      includeNoInject: true,
    });
    const misAttrHyb = await engine.recallAsync({
      scope: paperScope,
      query: 'In LongMemEval (2410.10813v2), what accuracy did QuantumEcho-70B achieve?',
      limit: 5,
      includeNoInject: true,
      embedFn: async () => [0.9, 0.1, 0, 0],
    });
    assert.equal(misAttrLex.length, 0, `跨论文张冠李戴查询应触发 CRAG-lite 零共现拒答，实际=${misAttrLex.length}`);
    assert.equal(misAttrHyb.length, 0, `真实体+虚构模型名查询在混合模式也应触发 CRAG-lite 拒答，实际=${misAttrHyb.length}`);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T12: cragMode 分级切换、preserveDocOrder 章节原序还原与 rerankFn 回调钩子', async () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const sc = 'group:9912';
    // 1. 乱序入库同一文档的 4 个章节
    const chunks = [
      'Section 4 Experiments: Benchmark evaluation of AuroraEngine on multi-hop retrieval.',
      'Section 1 Introduction: Overview of AuroraEngine motivation and problem setup.',
      'Section 3 Method: Core indexing architecture of AuroraEngine with sparse anchors.',
      'Section 2 Related Work: Comparison of AuroraEngine with prior memory stores.',
    ];
    for (const c of chunks) {
      const r = engine.addFact({ scope: sc, kind: 'document', content: c, importance: 3 });
      engine.upsertFactEmbedding({ factId: r.id, model: 'mock', vector: [0.95, 0.05, 0, 0] });
    }
    const ordered = engine.recall({
      scope: sc,
      query: 'Reconstruct the original reading order of AuroraEngine sections',
      limit: 4,
      includeNoInject: true,
    });
    assert.equal(ordered.length, 4);
    assert.ok(ordered[0].content.startsWith('Section 1'), `首片应为 Section 1，实际=${ordered[0].content.slice(0, 20)}`);
    assert.ok(ordered[1].content.startsWith('Section 2'), `次片应为 Section 2，实际=${ordered[1].content.slice(0, 20)}`);
    assert.ok(ordered[2].content.startsWith('Section 3'), `三片应为 Section 3，实际=${ordered[2].content.slice(0, 20)}`);
    assert.ok(ordered[3].content.startsWith('Section 4'), `末片应为 Section 4，实际=${ordered[3].content.slice(0, 20)}`);

    // 2. cragMode='soft' 在未同框英文专有词场景不硬返回空
    engine.addFact({ scope: sc, kind: 'document', content: 'NebulaCore runs on port 8080.', importance: 3 });
    const softHits = engine.recall({
      scope: sc,
      query: 'AuroraEngine and NebulaCore comparison',
      limit: 4,
      includeNoInject: true,
      cragMode: 'soft',
    });
    assert.ok(softHits.length > 0, 'soft 模式在双未同框英文名场景不应硬返回空');

    // 3. recallAsync 可选 rerankFn 钩子（支持重排与拒答）
    const reranked = await engine.recallAsync({
      scope: sc,
      query: 'AuroraEngine architecture',
      limit: 2,
      includeNoInject: true,
      embedFn: async () => [0.95, 0.05, 0, 0],
      rerankFn: async (_q, cands) => cands.filter((c) => c.content.includes('Section 3')),
    });
    assert.equal(reranked.length, 1);
    assert.ok(reranked[0].content.includes('Section 3'));

    const rerankAbstain = await engine.recallAsync({
      scope: sc,
      query: 'AuroraEngine architecture',
      limit: 2,
      includeNoInject: true,
      embedFn: async () => [0.95, 0.05, 0, 0],
      rerankFn: async () => [],
    });
    assert.equal(rerankAbstain.length, 0);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T13: FTS5 BM25 全历史召回不截断老记忆 + 泛化排障严格拒答 + 混合否定约束稳居 Top1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sm-t13-'));
  const engine = createSqliteMemoryEngine({ stateDir: dir, getOwnerQq: () => '10000001' });
  try {
    const sc = 'group:9913';
    const baseTs = Date.now() - 30 * 86400_000;
    // 1. 写入 1 条早期关键记忆 + 110 条较新干扰记忆，验证 FTS5 按 bm25() 排序不会因 updated_at DESC LIMIT 80 截漏老记忆
    engine.addFact({
      scope: sc,
      kind: 'document',
      content: '早期历史记录：Alice visited Kyoto tea gardens and collected vintage ceramics in spring.',
      importance: 3,
      nowMs: baseTs,
    });
    for (let i = 1; i <= 110; i += 1) {
      engine.addFact({
        scope: sc,
        kind: 'document',
        content: `常规会话切片 #${i}：Alice discussed daily routine, coffee habits, and weather updates in Seattle.`,
        importance: 3,
        nowMs: baseTs + i * 60_000,
      });
    }
    const oldHit = engine.recall({
      scope: sc,
      query: 'What did Alice collect in Kyoto gardens?',
      limit: 5,
      includeNoInject: true,
    });
    assert.ok(oldHit.length > 0 && oldHit[0].content.includes('vintage ceramics'), '老记忆应由 FTS5 bm25() 完整召回且稳居 Top1');

    // 2. 无锚点泛化排障问句严格模式拒答（仅擦边部分通用词不放行；完整命中真实症状才放行）
    const sc2 = 'group:9914';
    const bgDocs = [
      '日常开发巡检记录：构建流水线输出正常，日志级别保持 info。',
      '常规配置备忘：修改本地配置文件后建议重启守护进程，确认插件已重新加载。',
      '排查杂记：系统运行日志偶发网络抖动提示，通常重试一次后恢复正常。',
      '性能观察笔记：界面首屏渲染耗时受静态资源体积影响，可评估缓存头设置。',
      '安全红线条款：reasoning 推理帧严禁进入 echo_words 派生索引表，数据库约束会直接拒写。',
      '常规说明：dialogue 对话帧进入 echo_words 派生索引表属于正常流程。',
      '错误码说明：派生索引行数与游标不一致时会抛出状态告警并拒绝残缺结果。',
    ];
    for (let i = 0; i < bgDocs.length; i += 1) {
      const r = engine.addFact({ scope: sc2, kind: 'fact', content: bgDocs[i], importance: 3, nowMs: baseTs + i * 86400_000 });
      const vec = i === 4 ? [0.88, 0.47, 0, 0] : (i === 5 ? [0.90, 0.43, 0, 0] : (i === 6 ? [0.89, 0.45, 0, 0] : [0.3, 0.95, 0, 0]));
      engine.upsertFactEmbedding({ factId: r.id, model: 'mock', vector: vec });
    }
    const vague1 = engine.recall({ scope: sc2, query: '日志报错了怎么处理？', limit: 5, includeNoInject: true });
    const vague2 = engine.recall({ scope: sc2, query: '配置修改后界面加载慢怎么办？', limit: 5, includeNoInject: true });
    assert.equal(vague1.length, 0, '无具体锚点且缺少核心症状词「报错」的泛化排障问句应拒答');
    assert.equal(vague2.length, 0, '无具体锚点且缺少核心症状词「界面/慢」的泛化排障问句应拒答');

    // 3. 混合检索否定约束极性对齐：即使肯定干扰与无关旧文向量略高且更晚，真正否定约束仍稳居 Top1
    const negHyb = await engine.recallAsync({
      scope: sc2,
      query: '哪类帧严禁进入 echo_words 派生索引表？',
      limit: 5,
      includeNoInject: true,
      embedFn: async () => [0.90, 0.43, 0, 0],
    });
    assert.ok(negHyb.length > 0 && negHyb[0].content.includes('严禁进入 echo_words'), `否定约束混合召回应稳居 Top1，实际=${negHyb[0]?.content}`);
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('T14: SQLite 定时健康维护（runMaintenance: wal_checkpoint TRUNCATE + PRAGMA quick_check + 统计追踪）', () => {
  const dir = makeTempDir();
  const engine = createSqliteMemoryEngine({
    stateDir: dir,
    getOwnerQq: () => '10000001',
    maintenanceIntervalMs: 0,
  });
  try {
    engine.addFact({
      scope: 'global',
      category: '维护测试',
      content: '周期性 SQLite WAL 截断与完整性巡检护栏测试事实_MAINT_OK',
      importance: 3,
    });
    const res = engine.runMaintenance({ checkpointMode: 'TRUNCATE', runQuickCheck: true });
    assert.equal(res.ok, true, 'runMaintenance 应成功返回 ok=true');
    assert.equal(res.quickCheckOk, true, 'PRAGMA quick_check 必须通过');
    assert.equal(res.quickCheckResult, 'ok', 'quickCheckResult 必须为 ok');
    assert.equal(res.checkpoint.mode, 'TRUNCATE', 'checkpoint 模式应为 TRUNCATE');

    const stats = engine.getMaintenanceStats();
    assert.equal(stats.totalRuns, 1, 'totalRuns 应累计为 1');
    assert.equal(stats.lastQuickCheckOk, true, '统计中 lastQuickCheckOk 应为 true');
    assert.equal(stats.lastError, null, '统计中 lastError 应为 null');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
