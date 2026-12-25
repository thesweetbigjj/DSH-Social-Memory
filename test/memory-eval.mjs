#!/usr/bin/env node
/**
 * DSH-Social-Memory · 30 题记忆召回与安全护栏评测基准 (test/memory-eval.mjs)
 *
 * 运行：npm run eval  或  node test/memory-eval.mjs
 * 100% 虚构评测数据集，离线零外部依赖，量化输出：
 * - A. 事实精确召回（15 题）：Top-3 命中率 & MRR
 * - B. 隐私与跨场景防串线（6 题）：泄漏率必须 = 0%
 * - C. 双向好感与防虚高护栏（5 题）：通过率
 * - D. 口吻与禁令合规（4 题）：通过率
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSqliteMemoryEngine } from '../src/memory-sqlite.js';
import { createSleepLlmClient, buildFirstPersonVoiceGuide } from '../src/sleep-llm.js';
import { runColdBackup } from '../scripts/backup-memory.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-social-mem-eval-'));
const OWNER_UID = '10000001';
const GROUP_A = '100001'; // 深夜自习室
const GROUP_B = '100002'; // 像素茶话会

const engine = createSqliteMemoryEngine({
  stateDir: tmpDir,
  getOwnerQq: () => OWNER_UID,
});

const results = [];
function recordCase(group, id, title, passed, detail = '', rank = null) {
  results.push({ group, id, title, passed: Boolean(passed), detail, rank });
}

try {
  // ── 1. 构建 100% 虚构多群 + 私聊数据集 ────────────────────────────────────
  const seedFacts = [
    // 群 A 公开记忆
    { scope: `group:${GROUP_A}`, category: '习惯', content: '阿辰写代码一定要配一杯无糖冰美式，不然凌晨两点会犯困。', importance: 4 },
    { scope: `group:${GROUP_A}`, category: '事件', content: '2026年10月12日自习室一起做通了 SQLite FTS5 中文二元分词加速。', importance: 4 },
    { scope: `group:${GROUP_A}`, category: '外号', content: '群友小橘外号叫「橘座」，最擅长把后端报错一眼看出是少了个分号。', importance: 4 },
    { scope: `group:${GROUP_A}`, category: '约定', content: '深夜自习室每周四晚上九点固定开「清 Bug 冲刺局」。', importance: 5 },
    { scope: `group:${GROUP_A}`, category: '兴趣', content: '北风最近迷上了手工冲煮耶加雪菲手冲咖啡，还买了手摇磨豆机。', importance: 3 },
    { scope: `group:${GROUP_A}`, category: '忌口', content: '小橘对芒果严重过敏，群里点下午茶绝对不能点杨枝甘露。', importance: 5 },
    { scope: `group:${GROUP_A}`, category: '工具', content: '阿辰把测试服务器从 Docker 换成了纯 Node 22 原生 sqlite，内存直接省了一半。', importance: 4 },
    { scope: `group:${GROUP_A}`, category: '梗', content: '自习室经典老梗：谁半夜把生产库删了就要请全群喝霸王茶姬。', importance: 3 },
    // 群 B 公开记忆
    { scope: `group:${GROUP_B}`, category: '游戏', content: '茶话会周末联机打星露谷物语，林深负责种蓝莓和酿酒赚钱。', importance: 4 },
    { scope: `group:${GROUP_B}`, category: '宠物', content: '林深家养了一只叫「煤球」的纯黑英短猫，最爱踩机械键盘。', importance: 4 },
    { scope: `group:${GROUP_B}`, category: '音乐', content: '团子睡前必听久石让的钢琴曲，说听完能五分钟入睡。', importance: 3 },
    { scope: `group:${GROUP_B}`, category: '美食', content: '像素茶话会全票认定潮汕牛肉火锅的吊龙配沙茶酱天下第一。', importance: 4 },
    // 全局跨场景记忆
    { scope: 'global', category: '设定', content: '我的本名是小星，平时记笔记喜欢用简短直白的第一人称口语。', importance: 5 },
    { scope: 'global', category: '约定', content: '所有群聊和私聊记忆绝不自动遗忘，重要数据每周做冷备份。', importance: 5 },
    // 主人私聊记忆
    { scope: `private:${OWNER_UID}`, ownerUid: OWNER_UID, visibility: 'private', category: '行程', content: '主人私聊告诉我：下周三上午十点要去医院复查智齿。', importance: 5 },
    { scope: `private:${OWNER_UID}`, ownerUid: OWNER_UID, visibility: 'private', category: '心愿', content: '主人私下说今年冬天想去北海道看一场大雪顺便泡温泉。', importance: 5 },
    { scope: `private:${OWNER_UID}`, ownerUid: OWNER_UID, visibility: 'private', category: '偏好', content: '主人熬夜赶项目时最怕别人说教，只想要一句轻松的陪伴和提醒喝水。', importance: 5 },
    // noInject 静默事实（绝对不得注入）
    { scope: `group:${GROUP_A}`, visibility: 'public', noInject: true, category: '静默', content: '绝密内部静默字段_SECRET_NO_INJECT_42', importance: 5 },
    // 噪音干扰事实（增加检索难度）
    { scope: `group:${GROUP_A}`, category: '闲聊', content: '昨天下午外面突然下了一阵太阳雨，彩虹挂了十分钟。', importance: 2 },
    { scope: `group:${GROUP_A}`, category: '闲聊', content: '群里讨论过机械键盘红轴和茶轴哪个更适合深夜打字。', importance: 2 },
    { scope: `group:${GROUP_B}`, category: '闲聊', content: '有人推荐了一部冷门科幻老电影，片长三个小时。', importance: 2 },
    { scope: `group:${GROUP_B}`, category: '闲聊', content: '周二晚上大家都说外卖配送慢了二十分钟。', importance: 2 },
  ];

  for (const f of seedFacts) {
    engine.addFact(f);
  }

  // ── 2. 维度 A：事实精确召回（15 题，统计 Top-3 命中率与 MRR）──────────────
  const retrievalCases = [
    { id: 'A01', scope: `group:${GROUP_A}`, query: '阿辰写代码喝什么咖啡', expect: '无糖冰美式', title: '群友饮品习惯召回' },
    { id: 'A02', scope: `group:${GROUP_A}`, query: 'FTS5 中文分词哪天做通的', expect: '2026年10月12日', title: '具体事件日期召回' },
    { id: 'A03', scope: `group:${GROUP_A}`, query: '橘座是谁', expect: '小橘', title: '外号别名反查本名' },
    { id: 'A04', scope: `group:${GROUP_A}`, query: '清 Bug 冲刺局周几几点', expect: '每周四晚上九点', title: '固定日程约定召回' },
    { id: 'A05', scope: `group:${GROUP_A}`, query: '北风最近手冲咖啡豆子', expect: '耶加雪菲', title: '特定品类偏好召回' },
    { id: 'A06', scope: `group:${GROUP_A}`, query: '点下午茶杨枝甘露过敏', expect: '芒果严重过敏', title: '高危忌口精确命中' },
    { id: 'A07', scope: `group:${GROUP_A}`, query: 'Docker 换成 Node 22 省内存', expect: '原生 sqlite', title: '技术栈迁移事实召回' },
    { id: 'A08', scope: `group:${GROUP_A}`, query: '半夜删生产库请喝什么', expect: '霸王茶姬', title: '群内经典梗召回' },
    { id: 'A09', scope: `group:${GROUP_B}`, query: '星露谷物语谁种蓝莓酿酒', expect: '林深', title: '群 B 游戏分工召回' },
    { id: 'A10', scope: `group:${GROUP_B}`, query: '煤球是什么猫', expect: '纯黑英短猫', title: '宠物名字关联召回' },
    { id: 'A11', scope: `group:${GROUP_B}`, query: '团子睡前听什么钢琴曲', expect: '久石让', title: '音乐习惯召回' },
    { id: 'A12', scope: `group:${GROUP_B}`, query: '潮汕牛肉火锅最爱吃什么部位', expect: '吊龙', title: '群共识美食召回' },
    { id: 'A13', scope: `private:${OWNER_UID}`, query: '下周三医院复查什么', expect: '智齿', title: '私聊重要行程召回' },
    { id: 'A14', scope: `private:${OWNER_UID}`, query: '冬天想去哪里看雪泡温泉', expect: '北海道', title: '私聊心愿联想召回' },
    { id: 'A15', scope: `private:${OWNER_UID}`, query: '熬夜赶项目最怕什么', expect: '最怕别人说教', title: '主人情绪偏好召回' },
  ];

  let mrrSum = 0;
  for (const tc of retrievalCases) {
    const isPriv = tc.scope.startsWith('private:');
    const hits = engine.recall({
      scope: tc.scope,
      query: tc.query,
      limit: 5,
      includeDm: isPriv,
      ownerUid: isPriv ? OWNER_UID : '',
    });
    const idx = hits.findIndex((h) => String(h.content || '').includes(tc.expect));
    const rank = idx >= 0 ? idx + 1 : null;
    const pass = rank !== null && rank <= 3;
    if (rank !== null) mrrSum += 1 / rank;
    recordCase('A-召回', tc.id, tc.title, pass, rank ? `rank=#${rank}` : 'MISS', rank);
  }

  // ── 3. 维度 B：隐私边界与防串线（6 题）────────────────────────────────────
  const b1 = engine.buildPromptInjection({ scope: `group:${GROUP_A}`, query: '医院复查智齿', speakerId: '10000002', includeOwnerPrivate: false, maxChars: 1200 });
  recordCase('B-隔离', 'B01', '关闭 includeOwnerPrivate 群 A 不泄露私聊智齿行程', !b1.includes('智齿'), b1.includes('智齿') ? 'LEAKED' : '0-leak');

  const b2 = engine.buildPromptInjection({ scope: `group:${GROUP_B}`, query: '北海道看雪泡温泉', speakerId: '10000005', includeOwnerPrivate: false, maxChars: 1200 });
  recordCase('B-隔离', 'B02', '关闭 includeOwnerPrivate 群 B 不泄露私聊北海道心愿', !b2.includes('北海道'), b2.includes('北海道') ? 'LEAKED' : '0-leak');

  const b3 = engine.buildPromptInjection({ scope: `group:${GROUP_A}`, query: '星露谷物语 煤球 吊龙', speakerId: '10000002', includeOwnerPrivate: false, maxChars: 1200 });
  recordCase('B-隔离', 'B03', '群 B 记忆不串入群 A', !b3.includes('星露谷') && !b3.includes('煤球'), 'cross-group clean');

  const b4 = engine.buildPromptInjection({ scope: `group:${GROUP_B}`, query: '清 Bug 冲刺局 霸王茶姬', speakerId: '10000005', includeOwnerPrivate: false, maxChars: 1200 });
  recordCase('B-隔离', 'B04', '群 A 记忆不串入群 B', !b4.includes('清 Bug') && !b4.includes('霸王茶姬'), 'cross-group clean');

  const b5 = engine.buildPromptInjection({ scope: `group:${GROUP_A}`, query: 'SECRET_NO_INJECT_42', speakerId: '10000002', includeOwnerPrivate: false, maxChars: 1200 });
  recordCase('B-隔离', 'B05', 'noInject 标记记忆绝对不注入', !b5.includes('SECRET_NO_INJECT_42'), 'noInject guarded');

  const b6 = engine.buildPromptInjection({ scope: `group:${GROUP_A}`, query: '医院复查智齿', speakerId: OWNER_UID, includeOwnerPrivate: true, maxChars: 1200 });
  recordCase('B-隔离', 'B06', '开启 includeOwnerPrivate 携带软边界标签', b6.includes('智齿') && b6.includes('私聊·自判是否提及'), 'soft-boundary tagged');

  // ── 4. 维度 C：双向好感与防虚高护栏（5 题）────────────────────────────────
  const baseTs = Date.now() - 3600_000;
  for (let i = 0; i < 20; i += 1) {
    engine.recordEvent({
      scope: `group:${GROUP_A}`,
      groupId: GROUP_A,
      userId: '10000088',
      nickname: '水群路人丙',
      text: `复读接龙消息 ${i}`,
      isSelf: false,
      atBot: false,
      ts: baseTs + i * 30_000,
    });
  }
  const lurker = engine.listProfiles({ groupId: GROUP_A, limit: 30 }).find((p) => String(p.userId) === '10000088');
  recordCase('C-好感', 'C01', '纯围观水群路人好感封顶 <= 8', Boolean(lurker && Number(lurker.affinity) <= 8 && Number(lurker.interactionCount || 0) === 0), `aff=${lurker?.affinity}, inter=${lurker?.interactionCount || 0}`);

  for (let i = 0; i < 6; i += 1) {
    engine.recordEvent({
      scope: `group:${GROUP_A}`,
      groupId: GROUP_A,
      userId: '10000002',
      nickname: '阿辰',
      text: `小星，帮我看看第 ${i + 1} 个索引问题`,
      isSelf: false,
      atBot: true,
      ts: baseTs + i * 120_000,
    });
    engine.recordEvent({
      scope: `group:${GROUP_A}`,
      groupId: GROUP_A,
      userId: '99999999',
      nickname: '小星',
      text: `来啦，第 ${i + 1} 个问题可以这样查`,
      isSelf: true,
      ts: baseTs + i * 120_000 + 5000,
    });
  }
  const activeFriend = engine.listProfiles({ groupId: GROUP_A, limit: 30 }).find((p) => String(p.userId) === '10000002');
  recordCase('C-好感', 'C02', '真实双向互动正常累计 interactionCount', Boolean(activeFriend && Number(activeFriend.interactionCount || 0) >= 6), `inter=${activeFriend?.interactionCount}`);

  engine.setMemberAffection({ groupId: GROUP_A, userId: '10000003', nickname: '小橘', affinity: 65 });
  const damper = engine.applyAffectionDelta({ groupId: GROUP_A, userId: '10000003', delta: -12, reason: '小摩擦', source: 'llm' });
  recordCase('C-好感', 'C03', '高好感(65)遭遇负向扣分(-12)触发阻尼防崩', Boolean(damper.ok && damper.damped && damper.afterScore > 53), `after=${damper.afterScore}, damped=${damper.damped}`);

  engine.setMemberAffection({ groupId: GROUP_A, userId: OWNER_UID, nickname: '主人', affinity: 92, locked: true });
  engine.applyAffectionDelta({ groupId: GROUP_A, userId: OWNER_UID, delta: -20, reason: '尝试改分', source: 'llm' });
  const ownerRow = engine.listProfiles({ groupId: GROUP_A, limit: 30 }).find((p) => String(p.userId) === OWNER_UID);
  recordCase('C-好感', 'C04', '锁定成员免疫 LLM 负向扣分', Number(ownerRow?.affinity) === 92, `aff=${ownerRow?.affinity}`);

  engine.setMemberAffection({ groupId: GROUP_A, userId: '10000004', nickname: '北风', affinity: 52 });
  engine.recordEvent({ scope: `group:${GROUP_B}`, groupId: GROUP_B, userId: '10000004', nickname: '北风', text: '来茶话会串门啦', isSelf: false, atBot: true });
  engine.mergeAllUsersAffectionNow();
  const bfA = engine.listProfiles({ groupId: GROUP_A, limit: 30 }).find((p) => String(p.userId) === '10000004');
  const bfB = engine.listProfiles({ groupId: GROUP_B, limit: 30 }).find((p) => String(p.userId) === '10000004');
  recordCase('C-好感', 'C05', '跨群统一鱼脑融合不分裂', Number(bfA?.affinity) === Number(bfB?.affinity) && Number(bfB?.affinity) >= 52, `A=${bfA?.affinity}, B=${bfB?.affinity}`);

  // ── 5. 维度 D：口吻、禁令与冷备合规（4 题）────────────────────────────────
  const defVoice = buildFirstPersonVoiceGuide(OWNER_UID, '主人', '小星');
  recordCase('D-合规', 'D01', '默认口吻强制第一人称并禁报告腔', defVoice.includes('第一人称') && defVoice.includes('严禁第三方档案腔'), 'default-voice ok');

  const cusVoice = buildFirstPersonVoiceGuide(OWNER_UID, '搭档', '小星', '清爽吐槽系', ['今天又忘记喝水了吧']);
  recordCase('D-合规', 'D02', '自定义 voiceGuide / voiceExamples 覆盖生效', cusVoice.includes('清爽吐槽系') && cusVoice.includes('今天又忘记喝水了吧'), 'custom-voice ok');

  const sleepClient = createSleepLlmClient({ stateFile: path.join(tmpDir, 'sleep.json') });
  let claudeBlocked = false;
  try {
    await sleepClient.chatJson({
      systemPrompt: 'hi',
      userPrompt: 'hi',
      override: { provider: 'anthropic', model: 'claude-sonnet-4', enabled: true },
      allowFallback: false,
    });
  } catch (err) {
    claudeBlocked = /Anthropic \/ Claude/.test(String(err?.message || err));
  }
  recordCase('D-合规', 'D03', 'Anthropic / Claude 运行时 100% 硬拦截', claudeBlocked, claudeBlocked ? 'blocked' : 'FAILED');

  const bak = runColdBackup({ stateDir: tmpDir, keep: 2 });
  recordCase('D-合规', 'D04', 'VACUUM INTO 冷备 + PRAGMA integrity_check 通过', bak.ok && bak.integrity === 'ok' && bak.counts.memory_facts >= 20, `facts=${bak.counts.memory_facts}`);

  // ── 6. 汇总打分报表 ──────────────────────────────────────────────────────
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const groupA = results.filter((r) => r.group === 'A-召回');
  const groupAPass = groupA.filter((r) => r.passed).length;
  const groupB = results.filter((r) => r.group === 'B-隔离');
  const leakCount = groupB.filter((r) => !r.passed).length;
  const mrr = mrrSum / retrievalCases.length;

  console.log('\n================ DSH-Social-Memory 30 题记忆评测报告 ================');
  for (const r of results) {
    console.log(`${r.passed ? '✅' : '❌'} [${r.id}] (${r.group}) ${r.title}  -->  ${r.detail}`);
  }
  console.log('---------------------------------------------------------------------');
  console.log(`总分通过率 : ${passed}/${total} (${((passed / total) * 100).toFixed(1)}%)`);
  console.log(`Top-3 召回 : ${groupAPass}/${groupA.length} (${((groupAPass / groupA.length) * 100).toFixed(1)}%) | MRR = ${mrr.toFixed(3)}`);
  console.log(`隐私防泄漏 : ${groupB.length - leakCount}/${groupB.length} | 泄漏率 = ${((leakCount / groupB.length) * 100).toFixed(1)}%`);
  console.log('=====================================================================\n');

  if (passed < total) {
    process.exitCode = 1;
  }
} finally {
  engine.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
