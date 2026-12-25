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
