/**
 * SQLite 分层长期记忆 + 群友立体画像 + 夜间 Sleep 离线整理 · 模块化主入口 (src/memory-sqlite.js)
 *
 * 基于 Node 22+ 原生内置 `node:sqlite`（零外部 C++ 编译依赖），按职责拆分为 src/sqlite/* 子模块：
 * - sqlite/utils.js              ：CJK FTS5 二元分词、质量门控、防自反馈防火墙、行为统计与 Protobuf 名片清洗
 * - sqlite/schema.js             ：SQLite PRAGMA、DDL 建表与迁移、CJK FTS 回填、在线热备份与预编译语句
 * - sqlite/identity.js           ：主人身份与跨平台身份映射、好感配置、首批记忆保护锚点与作用域兼容
 * - sqlite/events-history.js     ：L0 原始事件流（双向直接互动计数/路人封顶 8 分）与历史消息分页/全文检索
 * - sqlite/facts-embeddings.js   ：L1 事实记忆 CRUD、冲突记录消解与语义向量嵌入管理
 * - sqlite/affection.js          ：多维好感度引擎、高好感负向阻尼、锁定保护、跨群统一融合与审计日志
 * - sqlite/profiles.js           ：L2 群友立体画像、群记忆、人际关系、同场互动抽样与画像语义归纳
 * - sqlite/retrieval.js          ：FTS5 + BM25 + 向量 RRF/MMR 混合召回与上下文提示词注入（软/硬边界控制）
 * - sqlite/wiki-dlq.js           ：Wiki 知识页合成、死信队列 (DLQ) 重放与整理水位线
 * - sqlite/sleep.js              ：夜间 4 阶段 Sleep 离线记忆整理与积压冲刷
 * - sqlite/analytics-backfill.js ：WebUI 概览统计、归档索引、关系星图与旧版回填迁移
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGroupEpisodes } from './group-episodes.js';
import { DEFAULT_AFFECTION_CONFIG, normalizeAffectionConfig } from './affection-system.js';
import { initSchemaAndMigrate } from './sqlite/schema.js';
import { createIdentityModule } from './sqlite/identity.js';
import { createEventsHistoryModule } from './sqlite/events-history.js';
import { createFactsEmbeddingsModule } from './sqlite/facts-embeddings.js';
import { createAffectionModule } from './sqlite/affection.js';
import { createProfilesModule } from './sqlite/profiles.js';
import { createRetrievalModule } from './sqlite/retrieval.js';
import { createWikiDlqModule } from './sqlite/wiki-dlq.js';
import { createSleepModule } from './sqlite/sleep.js';
import { createAnalyticsBackfillModule } from './sqlite/analytics-backfill.js';

export {
  MEMORY_SCHEMA_VERSION,
  buildCjkFtsTerms,
  filterEventsWithAntiFeedbackFirewall,
  passesMemoryQualityGate,
  cosineSimilarity,
  extractMemberFactsFromTexts,
  sanitizeDisplayName,
} from './sqlite/utils.js';

export function createSqliteMemoryEngine({
  stateDir = '',
  affectionConfig = DEFAULT_AFFECTION_CONFIG,
  getOwnerQq = null,
  getOwnerWechatId = null,
  getIdentityLinks = null,
  getMoodState = null,
  maintenanceIntervalMs = 6 * 3600_000,
  log = () => {},
} = {}) {
  fs.mkdirSync(stateDir, { recursive: true });
  const dbPath = path.join(stateDir, 'memory-v2.sqlite');
  const db = new DatabaseSync(dbPath);

  const ctx = {
    db,
    dbPath,
    stateDir,
    log,
    getOwnerQq,
    getOwnerWechatId,
    getIdentityLinks,
    getMoodState,
    closed: false,
    affCfg: normalizeAffectionConfig(affectionConfig),
    stmts: {},
    caches: {
      recentEmbedQueryCache: new Map(),
      pendingQueries: new Map(),
      factVectors: new Map(),
      profileHints: new Map(),
    },
    api: {},
    episodes: null,
  };

  const schemaMod = initSchemaAndMigrate(ctx);
  ctx.episodes = createGroupEpisodes(db, log);
  const identityMod = createIdentityModule(ctx);
  const eventsMod = createEventsHistoryModule(ctx);
  const factsMod = createFactsEmbeddingsModule(ctx);
  const affectionMod = createAffectionModule(ctx);
  const profilesMod = createProfilesModule(ctx);
  const retrievalMod = createRetrievalModule(ctx);
  const wikiDlqMod = createWikiDlqModule(ctx);
  const sleepMod = createSleepModule(ctx);
  const analyticsMod = createAnalyticsBackfillModule(ctx);

  Object.assign(
    ctx.api,
    schemaMod,
    identityMod,
    eventsMod,
    factsMod,
    affectionMod,
    profilesMod,
    retrievalMod,
    wikiDlqMod,
    sleepMod,
    analyticsMod
  );

  try {
    if (ctx.affCfg.mergeAllUserAffection !== false) affectionMod.mergeAllUsersAffectionNow();
    else affectionMod.mergeOwnerAffectionNow();
  } catch {}

  const maintenanceStats = {
    lastRunAt: 0,
    totalRuns: 0,
    lastQuickCheckOk: null,
    lastQuickCheckResult: null,
    lastCheckpoint: null,
    lastError: null,
  };

  function runMaintenance({ checkpointMode = 'TRUNCATE', runQuickCheck = true } = {}) {
    if (ctx.closed) return { ok: false, skipped: true, reason: 'closed' };
    const safeMode = /^(PASSIVE|FULL|RESTART|TRUNCATE)$/i.test(String(checkpointMode || ''))
      ? String(checkpointMode).toUpperCase()
      : 'TRUNCATE';
    const now = Date.now();
    try {
      const cpRow = db.prepare(`PRAGMA wal_checkpoint(${safeMode})`).get() || {};
      const cp = {
        mode: safeMode,
        busy: Number(cpRow.busy ?? 0),
        log: Number(cpRow.log ?? 0),
        checkpointed: Number(cpRow.checkpointed ?? 0),
      };
      let quickCheckOk = null;
      let quickCheckResult = null;
      if (runQuickCheck) {
        const qcRow = db.prepare('PRAGMA quick_check').get() || {};
        quickCheckResult = String(Object.values(qcRow)[0] ?? '').trim();
        quickCheckOk = quickCheckResult.toLowerCase() === 'ok';
      }
      maintenanceStats.lastRunAt = now;
      maintenanceStats.totalRuns += 1;
      maintenanceStats.lastCheckpoint = cp;
      maintenanceStats.lastQuickCheckOk = quickCheckOk;
      maintenanceStats.lastQuickCheckResult = quickCheckResult;
      maintenanceStats.lastError = null;
      if (quickCheckOk === false) {
        try { log(`[sqlite-maintenance] ⚠️ PRAGMA quick_check 异常: ${quickCheckResult}`); } catch {}
      } else {
        try { log(`[sqlite-maintenance] wal_checkpoint(${safeMode}) busy=${cp.busy} log=${cp.log} ckpt=${cp.checkpointed}${runQuickCheck ? ` quick_check=${quickCheckResult}` : ''}`); } catch {}
      }
      return { ok: quickCheckOk !== false, checkpoint: cp, quickCheckOk, quickCheckResult, ranAt: now };
    } catch (err) {
      const msg = String(err?.message || err);
      maintenanceStats.lastRunAt = now;
      maintenanceStats.lastError = msg;
      try { log(`[sqlite-maintenance] 维护失败（已忽略，不影响运行）: ${msg}`); } catch {}
      return { ok: false, error: msg, ranAt: now };
    }
  }

  let maintenanceStartupTimer = null;
  let maintenanceTimer = null;
  const intervalMs = Number(maintenanceIntervalMs);
  if (Number.isFinite(intervalMs) && intervalMs > 0) {
    maintenanceStartupTimer = setTimeout(() => {
      maintenanceStartupTimer = null;
      runMaintenance({ checkpointMode: 'TRUNCATE', runQuickCheck: true });
    }, 30_000);
    maintenanceStartupTimer.unref?.();
    maintenanceTimer = setInterval(() => {
      runMaintenance({ checkpointMode: 'TRUNCATE', runQuickCheck: true });
    }, intervalMs);
    maintenanceTimer.unref?.();
  }

  function close() {
    if (ctx.closed) return;
    ctx.closed = true;
    if (maintenanceStartupTimer) {
      clearTimeout(maintenanceStartupTimer);
      maintenanceStartupTimer = null;
    }
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer);
      maintenanceTimer = null;
    }
    for (const cache of Object.values(ctx.caches)) cache.clear();
    try { db.close(); } catch {}
  }

  return {
    dbPath,
    episodes: ctx.episodes,
    lastSleepTime: () => db.prepare('SELECT ran_at FROM sleep_runs ORDER BY id DESC LIMIT 1').get()?.ran_at || 0,
    getSchemaVersion: schemaMod.getSchemaVersion,
    createHotBackup: schemaMod.createHotBackup,
    recordEvent: eventsMod.recordEvent,
    addFact: factsMod.addFact,
    updateFact: factsMod.updateFact,
    archiveFact: factsMod.archiveFact,
    restoreFact: factsMod.restoreFact,
    undoSupersedeFact: factsMod.undoSupersedeFact,
    deleteFact: factsMod.deleteFact,
    upsertProfile: profilesMod.upsertProfile,
    deleteProfile: profilesMod.deleteProfile,
    listProfiles: profilesMod.listProfiles,
    listMemberEvents: profilesMod.listMemberEvents,
    searchHistory: eventsMod.searchHistory,
    getHistoryContext: eventsMod.getHistoryContext,
    listHistoryPage: eventsMod.listHistoryPage,
    upsertRelation: profilesMod.upsertRelation,
    deleteRelation: profilesMod.deleteRelation,
    getGroupMemory: profilesMod.getGroupMemory,
    saveGroupMemory: profilesMod.saveGroupMemory,
    getGroupDetail: profilesMod.getGroupDetail,
    getMemberDetail: profilesMod.getMemberDetail,
    collectMemberContextBundle: profilesMod.collectMemberContextBundle,
    collectDirectBotInteractionBundle: profilesMod.collectDirectBotInteractionBundle,
    listConflicts: factsMod.listConflicts,
    resolveConflict: factsMod.resolveConflict,
    consolidateMember: profilesMod.consolidateMember,
    consolidateMemberAsync: profilesMod.consolidateMemberAsync,
    flushBacklog: sleepMod.flushBacklog,
    recall: retrievalMod.recall,
    recallAsync: retrievalMod.recallAsync,
    openVerbatim: retrievalMod.openVerbatim,
    touchRecalledFacts: factsMod.touchRecalledFacts,
    getFirstOwnerAt: () => identityMod.resolveFirstOwnerAt(identityMod.resolveOwnerQq()),
    explainRecall: retrievalMod.explainRecall,
    upsertFactEmbedding: factsMod.upsertFactEmbedding,
    getEmbeddingStats: factsMod.getEmbeddingStats,
    syncMissingEmbeddings: factsMod.syncMissingEmbeddings,
    buildPromptInjection: retrievalMod.buildPromptInjection,
    listRecentRecalls: retrievalMod.listRecentRecalls,
    getAffectionConfig: identityMod.getAffectionConfig,
    setAffectionConfig: identityMod.setAffectionConfig,
    mergeOwnerAffectionNow: affectionMod.mergeOwnerAffectionNow,
    mergeAllUsersAffectionNow: affectionMod.mergeAllUsersAffectionNow,
    setMemberAffection: affectionMod.setMemberAffection,
    applyAffectionDelta: affectionMod.applyAffectionDelta,
    listAffectionLogs: affectionMod.listAffectionLogs,
    getAffectionOverview: affectionMod.getAffectionOverview,
    getWatermark: wikiDlqMod.getWatermark,
    setWatermark: wikiDlqMod.setWatermark,
    listWatermarks: wikiDlqMod.listWatermarks,
    runSleepConsolidation: sleepMod.runSleepConsolidation,
    runSleepConsolidationAsync: sleepMod.runSleepConsolidationAsync,
    enqueueDlq: wikiDlqMod.enqueueDlq,
    listDlq: wikiDlqMod.listDlq,
    getDlqStats: wikiDlqMod.getDlqStats,
    replayDlqItem: wikiDlqMod.replayDlqItem,
    replayAllPendingDlq: wikiDlqMod.replayAllPendingDlq,
    discardDlqItem: wikiDlqMod.discardDlqItem,
    getWikiPage: wikiDlqMod.getWikiPage,
    listWikiPages: wikiDlqMod.listWikiPages,
    rebuildWikiPages: wikiDlqMod.rebuildWikiPages,
    getArchiveIndex: analyticsMod.getArchiveIndex,
    getStarMapGraph: analyticsMod.getStarMapGraph,
    backfillFromSocialV2: analyticsMod.backfillFromSocialV2,
    getOverview: analyticsMod.getOverview,
    listUnconsolidatedProfiles: profilesMod.listUnconsolidatedProfiles,
    runMaintenance,
    getMaintenanceStats: () => ({ ...maintenanceStats }),
    close,
  };
}
