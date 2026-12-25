/**
 * DSH-Social-Memory · SQLite 分层记忆 + 群友画像 + 三维真实双向好感 + Sleep 整理统一运行时门面
 * (src/hakimi-memory/index.js)
 *
 * 原则：
 * 1. 绝不自动遗忘或物理删除记忆（已在 memory-sqlite.js & bm25-search.js 彻底禁用 21/30 天清理与归零衰减）；
 * 2. 统一鱼脑不分裂：人物画像与三维好感跨群/私聊互通（mergeAllUsersAffectionNow），严格按 visibility/scope 守住私聊悄悄话不进群；
 * 3. Sleep 夜间整理支持控制台动态切换任意 DSH/直连模型并落盘持久化。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteMemoryEngine, sanitizeDisplayName } from './memory-sqlite.js';
import { createSharedMemoryStore, normalizeSharedMemoryConfig, DEFAULT_SHARED_MEMORY_CONFIG } from './shared-memory.js';
import { createSleepLlmClient } from './sleep-llm.js';
import { createMemoryV2Routes } from './routes/memory-v2.js';
import { createSharedMemoryAndGenericRoutes } from './routes/shared-memory.js';

function readConfigObjectSafe(configFile) {
  try {
    if (configFile && fs.existsSync(configFile)) {
      const parsed = JSON.parse(fs.readFileSync(configFile, 'utf8'));
      if (parsed && typeof parsed === 'object') return parsed;
    }
  } catch {}
  return {};
}

function atomicWriteJsonSafe(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * 创建 DSH-Social-Memory 运行时实例。
 */
export function createHakimiMemoryRuntime({
  rootDir = process.cwd(),
  stateDir = path.join(process.cwd(), 'state'),
  getCfg = () => ({}),
  getContacts = () => ({ groups: [], friends: [] }),
  runViaDsh = null,
  getRoleName = () => 'AI伙伴',
  getOwnerCallName = () => '主人',
  getVoiceGuide = () => '',
  getVoiceExamples = () => [],
  log = () => {},
} = {}) {
  fs.mkdirSync(stateDir, { recursive: true });

  const getOwnerQq = () => {
    const cfg = getCfg() || {};
    const raw = cfg.ownerQQ || cfg.allow?.private?.[0] || '';
    return String(raw).replace(/\D/g, '');
  };

  const sqliteMemory = createSqliteMemoryEngine({
    stateDir,
    affectionConfig: {
      ...(getCfg()?.socialV2?.affection || {}),
      enabled: true,
      autoBackgroundEval: getCfg()?.socialV2?.affection?.autoBackgroundEval ?? true,
      mergeAllUserAffection: true,
    },
    getOwnerQq,
    getIdentityLinks: () => getCfg()?.socialV2?.identityLinks || [],
    log,
  });

  const sharedMemory = createSharedMemoryStore({
    filePath: path.join(stateDir, 'shared-memory.json'),
    getConfig: () => normalizeSharedMemoryConfig(getCfg()?.sharedMemory || DEFAULT_SHARED_MEMORY_CONFIG),
  });

  const sleepLlm = createSleepLlmClient({
    stateFile: path.join(stateDir, 'hakimi-sleep-model.json'),
    getBridgeCfg: getCfg,
    runViaDsh,
    getRoleName,
    getOwnerCallName,
    getOwnerQq,
    getVoiceGuide: () => String((typeof getVoiceGuide === 'function' ? getVoiceGuide() : '') || getCfg()?.voiceGuide || ''),
    getVoiceExamples: () => {
      const a = typeof getVoiceExamples === 'function' ? getVoiceExamples() : [];
      return Array.isArray(a) && a.length ? a : (Array.isArray(getCfg()?.voiceExamples) ? getCfg().voiceExamples : []);
    },
    log,
  });

  let sleepInFlight = false;
  let nightlyTimer = null;

  async function runSleepWithSemantic({ trigger = 'manual' } = {}) {
    if (sleepInFlight) {
      return { ok: false, skipped: true, reason: 'Sleep 整理正在运行中，请稍候' };
    }
    sleepInFlight = true;
    try {
      const cfgNow = sleepLlm.getConfig();
      const useLlm = Boolean(cfgNow.enabled);
      const res = await sqliteMemory.runSleepConsolidationAsync({
        nowMs: Date.now(),
        maxRawEvents: 12000,
        llmConsolidate: useLlm ? (args) => sleepLlm.consolidateEventsWithLlm(args) : null,
        embedFn: (txt) => sleepLlm.embedText(txt),
        embedModel: 'qwen3-embedding:0.6b',
        maxScopes: 6,
        batchSize: 80,
        maxBatchesPerScope: 6,
      });

      let deepProfiles = 0;
      if (useLlm && typeof sqliteMemory.listUnconsolidatedProfiles === 'function') {
        const candidates = sqliteMemory.listUnconsolidatedProfiles({ minMsgCount: 3, limit: 25 });
        for (const p of candidates) {
          try {
            const cr = await sqliteMemory.consolidateMemberAsync({
              groupId: p.groupId,
              userId: p.userId,
              llmConsolidate: (args) => sleepLlm.consolidateMemberProfileWithLlm(args),
            });
            if (cr?.ok && cr.mode === 'llm') deepProfiles += 1;
          } catch (err) {
            log(`[hakimi-sleep] 画像深度整理跳过 (${p.groupId}/${p.userId}): ${err?.message || err}`);
          }
        }
      }

      // Sleep 自动 LLM 好感度评估（解锁被动 24 分天花板，带防崩阻尼、哥哥保护与冷却节流）
      let affectionEvaluated = 0;
      const affCfgNow = sqliteMemory.getAffectionConfig?.() || {};
      if (useLlm && affCfgNow.enabled !== false && affCfgNow.llmEvalEnabled !== false && affCfgNow.autoBackgroundEval !== false) {
        let roAff = null;
        try {
          roAff = new DatabaseSync(sqliteMemory.dbPath, { readOnly: true });
          const nowEval = Date.now();
          const ownerUidNow = getOwnerQq();
          const recentCutoff = nowEval - 14 * 24 * 3600_000;
          const coolCutoff = nowEval - 12 * 3600_000;
          const affCandidates = roAff.prepare(`
            SELECT group_id, user_id, nickname, msg_count, affinity, trust, intimacy, affinity_updated_at
            FROM member_profiles
            WHERE group_id <> 'private'
              AND LOWER(group_id) NOT LIKE 'wechat:%'
              AND COALESCE(affinity_locked, 0) = 0
              AND user_id <> ?
              AND msg_count >= 10
              AND last_seen_at >= ?
              AND COALESCE(affinity_updated_at, 0) < ?
            ORDER BY interaction_count DESC, COALESCE(affinity_updated_at, 0) ASC, msg_count DESC
            LIMIT 120
          `).all(ownerUidNow || '', recentCutoff, coolCutoff);
          roAff.close();
          roAff = null;

          for (const cand of affCandidates) {
            if (affectionEvaluated >= 30) break;
            try {
              const det = sqliteMemory.getMemberDetail({ groupId: cand.group_id, userId: cand.user_id });
              if (!det?.profile || det.profile.affinityLocked) continue;
              const directBundle = sqliteMemory.collectDirectBotInteractionBundle?.({
                groupId: cand.group_id,
                userId: cand.user_id,
                nickname: det.profile.nickname || cand.nickname || '',
                windowRadius: 3,
                maxEvents: 30,
              });
              const directTurns = Number(directBundle?.directTurnsWithBot || 0);
              const dialogueEvents = Array.isArray(directBundle?.dialogueEvents) ? directBundle.dialogueEvents : [];
              // 仅对与我本人真正有过直接同场对话的成员触发自动好感评估，杜绝大群围观路人白涨好感
              if (directTurns <= 0 || !dialogueEvents.length) continue;

              const scopeStr = `group:${cand.group_id}`;
              const evalOut = await sleepLlm.evaluateAffectionWithLlm({
                roleName: typeof getRoleName === 'function' ? getRoleName(scopeStr) : 'AI伙伴',
                nickname: det.profile.nickname || cand.nickname || cand.user_id,
                userId: cand.user_id,
                currentScore: det.profile.affinity ?? 0,
                currentTrust: det.profile.trust ?? 0,
                currentIntimacy: det.profile.intimacy ?? 0,
                currentStage: det.profile.affinityStage?.label || '正常',
                msgCount: Number(det.profile.msgCount ?? cand.msg_count ?? 0),
                directTurnsWithBot: directTurns,
                botMentionCount: Number(directBundle?.botMentionCount || 0),
                botTotalInScope: Number(directBundle?.botTotalInScope || 0),
                profileRelation: det.profile.relation || '',
                profileSummary: det.profile.summary || '',
                profileTags: Array.isArray(det.profile.tags) ? det.profile.tags : [],
                dialogueEvents,
              });
              if (evalOut) {
                sqliteMemory.applyAffectionDelta({
                  groupId: cand.group_id,
                  userId: cand.user_id,
                  nickname: det.profile.nickname || cand.nickname || '',
                  delta: Number(evalOut.delta) || 0,
                  trustDelta: Number(evalOut.trustDelta) || 0,
                  intimacyDelta: Number(evalOut.intimacyDelta) || 0,
                  emotionTag: evalOut.emotionTag || 'neutral',
                  emotionLabel: evalOut.emotionLabel || '',
                  milestone: evalOut.milestone || '',
                  isFriendlyBanter: Boolean(evalOut.isFriendlyBanter),
                  reason: evalOut.reason || '夜间 Sleep 自动关系评估',
                  source: 'llm_sleep',
                });
                affectionEvaluated += 1;
              }
            } catch (err) {
              log(`[hakimi-sleep] 好感自动评估跳过 (${cand.group_id}/${cand.user_id}): ${err?.message || err}`);
            }
          }
        } catch (err) {
          log(`[hakimi-sleep] 好感自动评估候选扫描失败: ${err?.message || err}`);
        } finally {
          try { roAff?.close(); } catch {}
        }
      }

      // 统一鱼脑跨群好感与档案融合
      try {
        sqliteMemory.mergeAllUsersAffectionNow?.();
      } catch {}

      const summary = {
        ...res,
        deepProfiles,
        affectionEvaluated,
        trigger,
        modelUsed: useLlm ? `${cfgNow.provider}/${cfgNow.model}` : 'local-rules-only',
      };
      log(`[hakimi-sleep] Sleep 整理完成 (${trigger}, model=${summary.modelUsed}): 合并=${summary.mergedFacts || 0}, 画像=${(summary.updatedProfiles || 0) + deepProfiles}, 好感评估=${affectionEvaluated}, LLM事实=${summary.llmFactsAdded || 0}`);
      return summary;
    } finally {
      sleepInFlight = false;
    }
  }

  function rescheduleNightlySleep() {
    if (nightlyTimer) {
      clearTimeout(nightlyTimer);
      nightlyTimer = null;
    }
    const cfg = sleepLlm.getConfig();
    if (!cfg.autoNightlyEnabled) return;
    const now = new Date();
    const target = new Date(now);
    target.setHours(cfg.nightlyHour, cfg.nightlyMinute, 0, 0);
    if (target.getTime() <= now.getTime() + 60_000) {
      target.setDate(target.getDate() + 1);
    }
    const delayMs = Math.max(60_000, target.getTime() - now.getTime());
    nightlyTimer = setTimeout(async () => {
      try {
        await runSleepWithSemantic({ trigger: 'nightly' });
      } catch (err) {
        log(`[hakimi-sleep] 夜间定时 Sleep 失败: ${err?.message || err}`);
      } finally {
        rescheduleNightlySleep();
      }
    }, delayMs);
    if (typeof nightlyTimer.unref === 'function') nightlyTimer.unref();
  }

  // 启动时挂上夜间自动整理定时器
  rescheduleNightlySleep();

  const dummyPerm = {
    getConfig: () => ({ global: {}, roles: {}, groups: {}, limits: {} }),
    updateConfig: (x) => x || {},
  };
  const dummySilence = {
    getStats: () => ({}),
    getConfig: () => ({ mode: 'off', threshold: 0.5 }),
    updateConfig: (x) => x || {},
    resetStats: () => {},
  };

  const handleMemoryV2 = createMemoryV2Routes({
    getCfg,
    ROOT: rootDir,
    readConfigObject: readConfigObjectSafe,
    atomicWriteJson: atomicWriteJsonSafe,
    botPermissions: dummyPerm,
    silenceJudge: dummySilence,
    sqliteMemory,
    semanticAux: sleepLlm,
    normalizeSemanticAuxConfig: (x) => x,
    maskSemanticAuxConfig: () => ({
      enabled: sleepLlm.getConfig().enabled,
      backend: 'openai-compatible',
      openaiChatModel: `${sleepLlm.getConfig().provider}/${sleepLlm.getConfig().model}`,
      embeddingEnabled: true,
      embeddingBackend: 'ollama',
      embeddingModel: 'qwen3-embedding:0.6b',
      sleepLlmEnabled: sleepLlm.getConfig().enabled,
    }),
    runSleepWithSemantic,
    embedSingleFactQuietly: (factId, text) => {
      if (!factId || !text) return;
      Promise.resolve(sleepLlm.embedText(text))
        .then((vec) => {
          if (!Array.isArray(vec) || !vec.length) return;
          const modelLabel = vec.length === 256 ? 'local-hash-256d' : 'qwen3-embedding:0.6b';
          sqliteMemory.upsertFactEmbedding?.({ factId, model: modelLabel, vector: vec });
        })
        .catch(() => {});
    },
    currentEmbeddingModelLabel: () => 'qwen3-embedding:0.6b',
    getMemContactsCached: async (force = false) => {
      const raw = (typeof getContacts === 'function' ? await getContacts(Boolean(force)) : null) || {};
      const friends = Array.isArray(raw.friends) ? [...raw.friends] : [];
      const friendMap = raw.friendMap instanceof Map ? new Map(raw.friendMap) : new Map(friends.map((f) => [String(f.user_id || f.userId || ''), f]));
      const groupMap = raw.groupMap instanceof Map ? new Map(raw.groupMap) : new Map();
      // 若上游暂未返回群名，从配置文件的 fallbackGroups 补齐显示名称
      if (groupMap.size === 0) {
        const fallbackGroups = getCfg()?.fallbackGroups || {};
        for (const [gid, name] of Object.entries(fallbackGroups)) {
          if (!groupMap.has(gid)) groupMap.set(String(gid), String(name));
        }
      }
      const dismissedFriendUids = raw.dismissedFriendUids instanceof Set ? raw.dismissedFriendUids : new Set();
      return { friends, friendMap, groupMap, dismissedFriendUids };
    },
    sanitizeDisplayName,
    getRoleName,
    sleepLlm,
    rescheduleNightlySleep,
    log,
  });

  const handleSharedMemory = createSharedMemoryAndGenericRoutes({
    getCfg,
    ROOT: rootDir,
    readConfigObject: readConfigObjectSafe,
    atomicWriteJson: atomicWriteJsonSafe,
    sharedMemory,
    normalizeSharedMemoryConfig,
    normalizeGenericChannelConfig: (x) => x,
    log,
  });

  async function rewriteLegacyToFirstPerson({ scope = 'profiles_and_groups', batchSize = 6, dryRun = false, onlyKeys = null } = {}) {
    const ownerUid = getOwnerQq();
    const keyFilter = Array.isArray(onlyKeys) && onlyKeys.length > 0 ? new Set(onlyKeys.map((x) => String(x))) : null;
    const stripDash = (s) => String(s || '').replace(/——+|—+/g, '，').replace(/\s+/g, ' ').trim();
    const stats = {
      scope,
      dryRun: Boolean(dryRun),
      modelConfig: sleepLlm.getConfig(),
      profilesTotal: 0,
      profilesRewritten: 0,
      groupsTotal: 0,
      groupsRewritten: 0,
      factsTotal: 0,
      factsRewritten: 0,
      batchesRun: 0,
      primaryOkBatches: 0,
      fallbackBatches: 0,
      fallbackReasons: [],
      failedBatches: [],
      samples: [],
    };
    const db = new DatabaseSync(sqliteMemory.dbPath);
    try {
      if (scope === 'profiles_and_groups' || scope === 'profiles' || scope === 'all') {
        const allRows = db.prepare(
          "SELECT group_id, user_id, nickname, relation, summary, dm_summary FROM member_profiles WHERE (summary IS NOT NULL AND length(trim(summary)) > 0) OR (dm_summary IS NOT NULL AND length(trim(dm_summary)) > 0) ORDER BY updated_at DESC"
        ).all();
        const rows = keyFilter ? allRows.filter((r) => keyFilter.has(`${r.group_id}|${r.user_id}`)) : allRows;
        stats.profilesTotal = rows.length;
        const size = Math.max(1, Math.min(8, Number(batchSize) || 6));
        for (let i = 0; i < rows.length; i += size) {
          const chunk = rows.slice(i, i + size);
          const payload = chunk.map((r) => ({
            key: `${r.group_id}|${r.user_id}`,
            groupId: r.group_id,
            userId: r.user_id,
            isOwner: Boolean(ownerUid && String(r.user_id) === ownerUid),
            nickname: r.nickname || r.user_id,
            relation: r.relation || '',
            summary: r.summary || '',
            dmSummary: r.dm_summary || '',
          }));
          stats.batchesRun += 1;
          try {
            const { items, meta } = await sleepLlm.rewriteItemsToFirstPerson({ targetType: 'profile', items: payload });
            if (meta?.usedFallback) {
              stats.fallbackBatches += 1;
              stats.fallbackReasons.push({ batch: `profiles:${i}`, reason: meta.fallbackReason || 'fallback' });
            } else {
              stats.primaryOkBatches += 1;
            }
            const byKey = new Map(items.map((x) => [String(x?.key || ''), x]));
            for (const r of chunk) {
              const k = `${r.group_id}|${r.user_id}`;
              const hit = byKey.get(k);
              if (!hit) continue;
              const nextRel = stripDash(hit.relation || r.relation || '').slice(0, 40);
              const nextSum = stripDash(hit.summary || r.summary || '').slice(0, 240);
              const nextDm = r.dm_summary ? stripDash(hit.dmSummary || r.dm_summary).slice(0, 240) : (r.dm_summary || '');
              if (!nextSum) continue;
              if (!dryRun) {
                db.prepare(
                  'UPDATE member_profiles SET relation = ?, summary = ?, dm_summary = ?, updated_at = ? WHERE group_id = ? AND user_id = ?'
                ).run(nextRel, nextSum, nextDm, Date.now(), r.group_id, r.user_id);
              }
              stats.profilesRewritten += 1;
              if (stats.samples.length < 8 || String(r.user_id) === ownerUid) {
                stats.samples.push({
                  type: 'profile',
                  key: k,
                  nickname: r.nickname,
                  before: String(r.summary || '').slice(0, 90),
                  afterRel: nextRel,
                  after: nextSum,
                });
              }
            }
          } catch (err) {
            stats.failedBatches.push({ batch: `profiles:${i}`, error: String(err?.message || err).slice(0, 200) });
          }
        }
      }

      if (scope === 'profiles_and_groups' || scope === 'groups' || scope === 'all') {
        const grows = db.prepare(
          "SELECT scope, summary FROM group_memories WHERE summary IS NOT NULL AND length(trim(summary)) > 0"
        ).all();
        stats.groupsTotal = grows.length;
        if (grows.length > 0) {
          const payload = grows.map((g) => ({ key: g.scope, scope: g.scope, summary: g.summary }));
          stats.batchesRun += 1;
          try {
            const { items, meta } = await sleepLlm.rewriteItemsToFirstPerson({ targetType: 'group', items: payload });
            if (meta?.usedFallback) {
              stats.fallbackBatches += 1;
              stats.fallbackReasons.push({ batch: 'groups:0', reason: meta.fallbackReason || 'fallback' });
            } else {
              stats.primaryOkBatches += 1;
            }
            const byKey = new Map(items.map((x) => [String(x?.key || ''), x]));
            for (const g of grows) {
              const hit = byKey.get(String(g.scope)) || items.find((x) => String(x?.scope || '') === String(g.scope));
              const nextSum = stripDash(hit?.summary || hit?.content || hit?.text || '').slice(0, 220);
              if (!nextSum) continue;
              if (!dryRun) {
                db.prepare('UPDATE group_memories SET summary = ?, updated_at = ? WHERE scope = ?').run(nextSum, Date.now(), g.scope);
                // 同步替换 memory_wiki 中的旧群摘要
                const wk = `group:${g.scope}`;
                const wrow = db.prepare('SELECT markdown FROM memory_wiki WHERE wiki_key = ?').get(wk);
                if (wrow?.markdown && String(wrow.markdown).includes(String(g.summary))) {
                  const nextMd = String(wrow.markdown).replace(String(g.summary), nextSum);
                  db.prepare('UPDATE memory_wiki SET markdown = ?, updated_at = ? WHERE wiki_key = ?').run(nextMd, Date.now(), wk);
                }
              }
              stats.groupsRewritten += 1;
              stats.samples.push({ type: 'group', key: g.scope, before: String(g.summary).slice(0, 80), after: nextSum });
            }
          } catch (err) {
            stats.failedBatches.push({ batch: 'groups:0', error: String(err?.message || err).slice(0, 200) });
          }
        }
      }

      if (scope === 'facts' || scope === 'all') {
        // 严格保留手动写入的长期记忆，仅改写后台 Sleep 生成的 llm_sleep / fact / episodic，只改写后台 Sleep 生成的 llm_sleep / fact / episodic
        const nameMap = new Map();
        for (const p of db.prepare('SELECT user_id, nickname FROM member_profiles WHERE nickname IS NOT NULL').all()) {
          const uidStr = String(p.user_id || '').trim();
          if (uidStr && !nameMap.has(uidStr)) nameMap.set(uidStr, String(p.nickname || '').trim());
        }
        const allFrows = db.prepare(
          "SELECT id, scope, category, owner_uid, content FROM memory_facts WHERE archived = 0 AND kind IN ('llm_sleep','fact','episodic') ORDER BY id ASC"
        ).all();
        const frows = keyFilter ? allFrows.filter((r) => keyFilter.has(String(r.id))) : allFrows;
        stats.factsTotal = frows.length;
        const fSize = Math.max(4, Math.min(24, Number(batchSize) || 18));
        for (let i = 0; i < frows.length; i += fSize) {
          const chunk = frows.slice(i, i + fSize);
          const payload = chunk.map((r) => {
            const ouid = String(r.owner_uid || '').replace(/\D/g, '');
            const isOwn = Boolean(ouid && ownerUid && ouid === ownerUid) || String(r.scope || '').startsWith('private:');
            return {
              key: String(r.id),
              scope: r.scope,
              category: r.category,
              ownerName: isOwn ? '哥哥' : (ouid ? (nameMap.get(ouid) || '') : ''),
              content: r.content,
            };
          });
          stats.batchesRun += 1;
          try {
            const { items, meta } = await sleepLlm.rewriteItemsToFirstPerson({ targetType: 'fact', items: payload });
            if (meta?.usedFallback) {
              stats.fallbackBatches += 1;
              stats.fallbackReasons.push({ batch: `facts:${i}`, reason: meta.fallbackReason || 'fallback' });
            } else {
              stats.primaryOkBatches += 1;
            }
            const byKey = new Map();
            for (const x of items) {
              const k = String(x?.key ?? x?.id ?? '').replace(/^#/, '').trim();
              if (k) byKey.set(k, x);
            }
            for (let idx = 0; idx < chunk.length; idx += 1) {
              const r = chunk[idx];
              const hit = byKey.get(String(r.id)) || (items.length === chunk.length ? items[idx] : null);
              const nextContent = stripDash(hit?.content || hit?.text || hit?.summary || '').slice(0, 220);
              if (!nextContent || nextContent.length < 4) continue;
              if (!dryRun) {
                const ur = sqliteMemory.updateFact?.({ id: r.id, content: nextContent });
                if (ur && ur.ok === false) {
                  // 若命中质量门（极短词等），直接更新主表保证不丢失
                  db.prepare('UPDATE memory_facts SET content = ?, updated_at = ? WHERE id = ?').run(nextContent, Date.now(), r.id);
                }
                const vec = await sleepLlm.embedText(nextContent);
                if (Array.isArray(vec) && vec.length) {
                  const modelLabel = vec.length === 256 ? 'local-hash-256d' : 'qwen3-embedding:0.6b';
                  sqliteMemory.upsertFactEmbedding?.({ factId: r.id, model: modelLabel, vector: vec });
                }
              }
              stats.factsRewritten += 1;
              if (stats.samples.length < 10 || (String(r.scope || '').startsWith('private:') && stats.samples.filter((s) => s.scope?.startsWith('private:')).length < 4)) {
                stats.samples.push({
                  type: 'fact',
                  key: String(r.id),
                  scope: r.scope,
                  before: String(r.content || '').slice(0, 90),
                  after: nextContent,
                });
              }
            }
          } catch (err) {
            stats.failedBatches.push({ batch: `facts:${i}`, error: String(err?.message || err).slice(0, 200) });
          }
        }
      }
    } finally {
      try { db.close(); } catch {}
    }
    log(`[dsh-social-memory] 第一人称批量重写完成 (${scope}): profiles=${stats.profilesRewritten}/${stats.profilesTotal}, groups=${stats.groupsRewritten}/${stats.groupsTotal}, facts=${stats.factsRewritten}/${stats.factsTotal}, primaryOk=${stats.primaryOkBatches}, fallbackBatches=${stats.fallbackBatches}, failed=${stats.failedBatches.length}`);
    return stats;
  }

  async function handleApiRequest(req, res, url, helpers) {
    if (req.method === 'POST' && url.pathname === '/api/memory-v2/rewrite-first-person') {
      try {
        const body = await helpers.readBody();
        const result = await rewriteLegacyToFirstPerson(body || {});
        helpers.sendJson({ ok: true, ...result });
      } catch (err) {
        helpers.sendJson({ ok: false, error: err?.message || String(err) }, 500);
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/api/memory-v2/tide-sync') {
      try {
        const body = await helpers.readBody();
        const result = syncFromTideOp(body || {});
        helpers.sendJson({ ok: true, ...result });
      } catch (err) {
        helpers.sendJson({ ok: false, error: err?.message || String(err) }, 500);
      }
      return true;
    }
    if (url.pathname.startsWith('/api/memory-v2/') || url.pathname === '/api/semantic-aux' || url.pathname.startsWith('/api/semantic-aux/')) {
      return handleMemoryV2(req, res, url, helpers);
    }
    if (url.pathname.startsWith('/api/shared-memory/admin/')) {
      return handleSharedMemory(req, res, url, helpers);
    }
    return false;
  }

  /**
   * 实时记录收到或发出的 QQ 消息到 L0 raw_events + 更新 L2 member_profiles（永不抛出阻塞主流程）。
   */
  function recordChatMessage({
    channelKey = '',
    userId = '',
    nickname = '',
    text = '',
    isSelf = false,
    messageId = '',
    atBot = false,
    createdAt = Date.now(),
  } = {}) {
    try {
      const key = String(channelKey || '').trim();
      const plain = String(text || '').trim();
      if (!key || !plain) return;
      const isPrivate = key.startsWith('private:');
      const groupId = isPrivate ? 'private' : key.replace(/^group:/, '');
      const uid = String(userId || (isPrivate ? key.replace(/^private:/, '') : '')).replace(/\D/g, '');
      const ownerUid = getOwnerQq();
      let cleanNick = sanitizeDisplayName(nickname || uid, 40);
      // 防止私聊通道把哥哥的昵称误覆写为字面量「私聊」或纯数字
      if (!isSelf && uid && ownerUid && uid === ownerUid && (!cleanNick || cleanNick === '私聊' || cleanNick === uid)) {
        cleanNick = '哥哥';
      }
      sqliteMemory.recordEvent({
        scope: key,
        groupId,
        userId: uid,
        nickname: cleanNick,
        text: plain.slice(0, 1000),
        isSelf: Boolean(isSelf),
        messageId: String(messageId || ''),
        isDirectToBot: Boolean(atBot || isPrivate),
        atBot: Boolean(atBot),
        createdAt: Number(createdAt) || Date.now(),
      });
    } catch {}
  }

  function tideFactKeyOf(tideId) {
    const clean = String(tideId || '').trim();
    return clean ? `tide:${clean.slice(0, 42)}` : '';
  }

  function hasSyncedFact(tideId, content) {
    let ro = null;
    try {
      ro = new DatabaseSync(sqliteMemory.dbPath, { readOnly: true });
      const fk = tideFactKeyOf(tideId);
      if (fk) {
        const hitKey = ro.prepare('SELECT id FROM memory_facts WHERE fact_key = ? LIMIT 1').get(fk);
        if (hitKey?.id) return Number(hitKey.id);
      }
      if (content) {
        const hitTxt = ro.prepare('SELECT id FROM memory_facts WHERE content = ? LIMIT 1').get(content);
        if (hitTxt?.id) return Number(hitTxt.id);
      }
      return 0;
    } catch {
      return 0;
    } finally {
      try { ro?.close(); } catch {}
    }
  }

  function findFactIdsByTideId(tideId, fallbackText = '') {
    let ro = null;
    try {
      ro = new DatabaseSync(sqliteMemory.dbPath, { readOnly: true });
      const ids = new Set();
      const fk = tideFactKeyOf(tideId);
      if (fk) {
        for (const r of ro.prepare('SELECT id FROM memory_facts WHERE fact_key = ?').all(fk)) {
          if (Number(r.id) > 0) ids.add(Number(r.id));
        }
      }
      if (ids.size === 0 && fallbackText) {
        for (const r of ro.prepare('SELECT id FROM memory_facts WHERE content = ?').all(fallbackText)) {
          if (Number(r.id) > 0) ids.add(Number(r.id));
        }
      }
      return [...ids];
    } catch {
      return [];
    } finally {
      try { ro?.close(); } catch {}
    }
  }

  /**
   * 将一条外部记忆（如调用 remember / writeLongMemory）同步到 SQLite。
   */
  function syncFactFromLongMemory({ id = '', text = '', scope = 'private', category = '其他', importance = 4, personId = null, kind = 'tide_sync', createdAt = Date.now() } = {}) {
    try {
      const content = String(text || '').trim();
      if (!content) return null;
      const existedId = hasSyncedFact(id, content);
      if (existedId) return { ok: true, id: existedId, deduped: true };

      const sc = String(scope || 'private').trim();
      const isPriv = sc === 'private' || sc.startsWith('private:');
      const ownerQq = getOwnerQq();
      const ownerUid = personId && /^qq:(\d+)$/.test(personId)
        ? personId.slice(3)
        : (isPriv ? ownerQq : '');
      const dbScope = sc === 'public'
        ? 'global'
        : (sc.startsWith('group:') ? sc : `private:${ownerQq || 'owner'}`);
      const visibility = isPriv ? 'dm' : 'public';
      const impInt = importance <= 1 ? Math.max(1, Math.min(5, Math.round(importance * 5) || 3)) : Math.max(1, Math.min(5, Math.round(importance)));
      const created = sqliteMemory.addFact({
        scope: dbScope,
        kind: String(kind || 'tide_sync').slice(0, 24),
        factKey: tideFactKeyOf(id),
        ownerUid,
        category: String(category || '其他').slice(0, 16),
        content,
        importance: impInt,
        visibility,
        nowMs: Number(createdAt) || Date.now(),
        autoSupersede: false,
      });
      const newId = Number(created?.id || created || 0);
      if (newId > 0) {
        Promise.resolve(sleepLlm.embedText(content))
          .then((vec) => {
            if (!Array.isArray(vec) || !vec.length) return;
            const modelLabel = vec.length === 256 ? 'local-hash-256d' : 'qwen3-embedding:0.6b';
            sqliteMemory.upsertFactEmbedding?.({ factId: newId, model: modelLabel, vector: vec });
          })
          .catch(() => {});
      }
      return created;
    } catch {
      return null;
    }
  }

  /**
   * 接收来自 DSH Host 工具（remember / change_impression / forget / withdraw）或 JSON 对账的同步操作。
   */
  function syncFromTideOp(payload = {}) {
    const op = String(payload.op || '').trim();
    const tideId = String(payload.id || '').trim();
    if (op === 'remember' && payload.entry?.text) {
      const e = payload.entry;
      const ts = e.createdAt ? Date.parse(e.createdAt) : (Number(payload.ts) || Date.now());
      const res = syncFactFromLongMemory({
        id: e.id || tideId,
        text: e.text,
        scope: e.scope || 'private',
        category: e.category === 'stable_profile' ? '身份' : '事件',
        importance: e.importance ?? 0.5,
        personId: e.personId || null,
        kind: 'tide_host',
        createdAt: Number.isFinite(ts) ? ts : Date.now(),
      });
      return { op, synced: Boolean(res?.ok || res?.id), deduped: Boolean(res?.deduped), factId: Number(res?.id || 0) };
    }
    if (op === 'change_impression' && payload.impression?.text) {
      const imp = payload.impression;
      const uidMatch = /^qq:(\d+)$/.exec(String(imp.personId || ''));
      const uid = uidMatch ? uidMatch[1] : '';
      const ts = imp.at ? Date.parse(imp.at) : (Number(payload.ts) || Date.now());
      const factRes = syncFactFromLongMemory({
        id: imp.id || tideId,
        text: imp.text,
        scope: imp.scope || 'public',
        category: '印象',
        importance: 4,
        personId: imp.personId || null,
        kind: 'tide_impression',
        createdAt: Number.isFinite(ts) ? ts : Date.now(),
      });
      // 同时同步更新该人的画像 summary（跨群与私聊统一跟人走）
      if (uid) {
        try {
          const ownerUid = getOwnerQq();
          const personName = sanitizeDisplayName(
            payload.person?.name || (uid === ownerUid ? '哥哥' : uid),
            40,
          );
          const allProfs = sqliteMemory.listProfiles({ limit: 200 }).filter((p) => String(p.userId) === uid);
          const targetGroups = new Set(allProfs.map((p) => p.groupId));
          if (targetGroups.size === 0) targetGroups.add('private');
          const impText = String(imp.text || '').trim();
          for (const gid of targetGroups) {
            const cur = allProfs.find((p) => p.groupId === gid);
            const curSum = String(cur?.summary || '').trim();
            const nextSum = !curSum
              ? impText.slice(0, 240)
              : (curSum.includes(impText) ? curSum : `${curSum}；${impText}`.slice(0, 240));
            sqliteMemory.upsertProfile({
              groupId: gid,
              userId: uid,
              nickname: cur?.nickname || personName,
              summary: nextSum,
              tags: Array.isArray(cur?.tags) ? cur.tags : null,
              aliases: Array.isArray(cur?.aliases) ? cur.aliases : null,
              relation: cur?.relation || (uid === ownerUid ? `最信任的${getOwnerCallName()} / 创造者` : undefined),
              nowMs: Date.now(),
            });
          }
        } catch {}
      }
      return { op, synced: Boolean(factRes?.ok || factRes?.id), deduped: Boolean(factRes?.deduped), factId: Number(factRes?.id || 0), uid };
    }
    if ((op === 'forget' || op === 'withdraw') && tideId) {
      const ids = findFactIdsByTideId(tideId, String(payload.text || ''));
      let touched = 0;
      for (const fid of ids) {
        try {
          if (op === 'withdraw' && payload.restore) {
            sqliteMemory.restoreFact?.(fid);
          } else {
            // 仅软归档，绝不物理删除
            sqliteMemory.archiveFact?.(fid, Date.now());
          }
          touched += 1;
        } catch {}
      }
      return { op, touched };
    }
    return { op, skipped: true };
  }

  // ── 对账兜底：每 15 秒轻量检查 tide-memory 统一脑库 JSON 的 mtime 变化，自动增量同步到 SQLite ──
  const cfgDir = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const tideBrainSid = 'session-29e9855d-f409-49bc-96b6-104eceb898a5';
  const tideBrainHash = crypto.createHash('sha256').update(tideBrainSid).digest('hex');
  const tideStoreFile = path.join(cfgDir, 'tide-memory', `${tideBrainHash}.json`);
  let lastTideMtimeMs = 0;
  let tideWatchTimer = null;

  function reconcileFromTideStore(force = false) {
    try {
      if (!fs.existsSync(tideStoreFile)) return { ok: false, reason: 'missing' };
      const st = fs.statSync(tideStoreFile);
      if (!force && st.mtimeMs === lastTideMtimeMs) return { ok: true, unchanged: true };
      lastTideMtimeMs = st.mtimeMs;
      const store = JSON.parse(fs.readFileSync(tideStoreFile, 'utf8'));
      const peopleMap = new Map((store.people || []).map((p) => [p.id, p]));
      let addedFacts = 0;
      let addedImps = 0;
      for (const m of (store.memories || [])) {
        if (!m || !m.text || m.已被取代 || m.deletedAt || m.refinedSkip) continue;
        const r = syncFromTideOp({ op: 'remember', id: m.id, entry: m });
        if (r?.synced && !r?.deduped) addedFacts += 1;
      }
      for (const imp of (store.impressions || [])) {
        if (!imp || !imp.text || imp.deletedAt) continue;
        const r = syncFromTideOp({
          op: 'change_impression',
          id: imp.id,
          impression: imp,
          person: peopleMap.get(imp.personId) || null,
        });
        if (r?.synced && !r?.deduped) addedImps += 1;
      }
      if (addedFacts > 0 || addedImps > 0) {
        log(`[hakimi-sync] 从 tide-memory 增量同步入 SQLite：新事实=${addedFacts}, 新印象=${addedImps}`);
      }
      return { ok: true, addedFacts, addedImps };
    } catch {
      return { ok: false };
    }
  }

  // 启动后异步执行首次对账 + 15 秒轻量 mtime 轮询
  setTimeout(() => reconcileFromTideStore(true), 2500).unref?.();
  tideWatchTimer = setInterval(() => reconcileFromTideStore(false), 15_000);
  if (typeof tideWatchTimer.unref === 'function') tideWatchTimer.unref();

  /**
   * 群聊场景下，为本轮在场的活跃群友拼一份紧凑的【本轮在场熟人与关系】名册：
   * - 仅查公开群画像（绝不读 dm_nickname / dm_relation / dm_summary）；
   * - 从 member_relations 读取这批在场成员之间的显式关系（如「角色A → 群友B：搭档」），
   *   解决单人画像盲区和多人混聊认错人的问题。
   */
  function renderActiveGroupRosterBlock({ groupId = '', activeUids = [], ownerUid = '' } = {}) {
    const gid = String(groupId || '').trim();
    if (!gid || gid === 'private') return '';
    const orderedUids = [];
    const seen = new Set();
    for (const raw of (Array.isArray(activeUids) ? activeUids : [])) {
      const u = String(raw || '').replace(/\D/g, '');
      if (!u || seen.has(u)) continue;
      seen.add(u);
      orderedUids.push(u);
      if (orderedUids.length >= 6) break;
    }
    if (!orderedUids.length) return '';

    let ro = null;
    try {
      ro = new DatabaseSync(sqliteMemory.dbPath, { readOnly: true });
      const scope = `group:${gid}`;
      const memberLines = [];
      const uidNameMap = new Map();

      const stmtGroupProf = ro.prepare(
        `SELECT user_id, nickname, aliases_json, relation, summary FROM member_profiles WHERE group_id = ? AND user_id = ? LIMIT 1`
      );
      const stmtAnyPublicProf = ro.prepare(
        `SELECT user_id, nickname, aliases_json, relation, summary FROM member_profiles WHERE user_id = ? AND group_id <> 'private' AND LOWER(group_id) NOT LIKE 'wechat:%' ORDER BY updated_at DESC LIMIT 1`
      );

      for (const u of orderedUids) {
        const row = stmtGroupProf.get(gid, u) || stmtAnyPublicProf.get(u) || null;
        const isOwner = Boolean(ownerUid && u === ownerUid);
        const rawNick = sanitizeDisplayName(row?.nickname || (isOwner ? '哥哥' : u), 24) || (isOwner ? '哥哥' : u);
        uidNameMap.set(u, isOwner ? `哥哥(${rawNick})` : rawNick);

        let aliases = [];
        try {
          const arr = JSON.parse(row?.aliases_json || '[]');
          if (Array.isArray(arr)) {
            aliases = arr
              .map((x) => sanitizeDisplayName(x, 18))
              .filter((x) => x && x !== rawNick)
              .slice(0, 3);
          }
        } catch {}

        const rel = String(row?.relation || '').replace(/\s+/g, ' ').trim().slice(0, 32);
        const sumShort = String(row?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 56);
        if (isOwner) {
          const aliasNote = aliases.length ? `，群里常叫:${aliases.join('/')}` : '';
          const ownerCall = getOwnerCallName() || '主人';
          memberLines.push(`- ${ownerCall}（本群名片:${rawNick}${aliasNote}，UID:${u}）：最亲近的人`);
        } else if (row && (rel || sumShort || aliases.length)) {
          const aliasPart = aliases.length ? `（又称:${aliases.join('/')}）` : '';
          const desc = rel || sumShort;
          memberLines.push(`- ${rawNick}${aliasPart} (QQ:${u})：${desc}`);
        }
      }

      // 读取本群 member_relations 中与在场成员直接相关的关系（双方都在场优先）
      const relRows = ro.prepare(
        `SELECT owner_uid, target_uid, target_name, relation, note FROM member_relations WHERE scope = ? ORDER BY updated_at DESC LIMIT 60`
      ).all(scope);

      const inScene = new Set(orderedUids);
      const pickedRels = [];
      const relSeen = new Set();
      const scored = [];
      const strongRelRe = /主人|爸爸|爹|创造者|养|老公|老婆|cp|猫娘|女仆/i;
      for (const r of relRows) {
        const a = String(r.owner_uid || '').replace(/\D/g, '');
        const b = String(r.target_uid || '').replace(/\D/g, '');
        if (!a || !r.relation) continue;
        const aIn = inScene.has(a);
        const bIn = b ? inScene.has(b) : false;
        if (!aIn && !bIn) continue;
        const isStrong = strongRelRe.test(`${r.relation} ${r.note || ''}`);
        // 双方都在场直接纳入；仅单端在场时，只保留强归属/身份关系（如 主人/爸爸/爹），避免大群拉进无关路人
        if (!(aIn && bIn) && !isStrong) continue;
        const score = (aIn && bIn ? 10 : 3) + (isStrong ? 5 : 0);
        scored.push({ r, a, b, bothIn: aIn && bIn, score });
      }
      scored.sort((x, y) => y.score - x.score);

      let oneSideCount = 0;
      for (const item of scored) {
        const { r, a, b, bothIn } = item;
        if (!bothIn && oneSideCount >= 2) continue;
        const fromName = uidNameMap.get(a)
          || sanitizeDisplayName(stmtGroupProf.get(gid, a)?.nickname || a, 20)
          || a;
        const toName = (b && uidNameMap.get(b))
          || sanitizeDisplayName(r.target_name || (b ? stmtGroupProf.get(gid, b)?.nickname : '') || b || '', 20)
          || b;
        if (!fromName || !toName || fromName === toName) continue;
        const dedupKey = `${a}->${b || toName}`;
        if (relSeen.has(dedupKey)) continue;
        relSeen.add(dedupKey);
        const relText = String(r.relation || '').replace(/\s+/g, ' ').trim().slice(0, 28);
        const noteText = String(r.note || '').replace(/\s+/g, ' ').trim().slice(0, 42);
        const detail = noteText ? `${relText}（${noteText}）` : relText;
        pickedRels.push(`- ${fromName} → ${toName}：${detail}`);
        if (!bothIn) oneSideCount += 1;
        if (pickedRels.length >= 6) break;
      }

      const out = [];
      if (memberLines.length) {
        out.push('【本轮在场熟人与关系】（注意区分各人身份与他人的「主人/爸爸」称呼，别串人）');
        out.push(...memberLines);
      }
      if (pickedRels.length) {
        if (!out.length) out.push('【本轮在场熟人与关系】');
        out.push('群友关系：');
        out.push(...pickedRels);
      }
      const joined = out.join('\n').trim();
      return joined.length <= 620 ? joined : `${joined.slice(0, 619)}…`;
    } catch {
      return '';
    } finally {
      try { ro?.close(); } catch {}
    }
  }

  /**
   * 为唤醒提示渲染统一鱼脑的人物画像 + 好感度 + 长期事实块（严格遵守 private 零泄漏红线与「差点没了」必见例外）。
   */
  function renderSpeakerPortraitHint({ channelKey = '', speakerUid = '', activeSpeakerUids = [], query = '' } = {}) {
    try {
      const key = String(channelKey || '').trim();
      const isPrivate = key.startsWith('private:');
      const groupId = isPrivate ? 'private' : key.replace(/^group:/, '');
      const uid = String(speakerUid || '').replace(/\D/g, '');
      const ownerUid = getOwnerQq();

      let block = sqliteMemory.buildPromptInjection({
        scope: key || (isPrivate ? `private:${ownerUid}` : 'public'),
        speakerId: uid,
        query: String(query || '').slice(0, 200),
        maxChars: isPrivate ? 900 : 960,
        includeOwnerPrivate: !isPrivate,
        recordTrace: true,
      }) || '';

      // 1) 私聊可选必见关键词（可通过 config.json 的 mustKeepKeywords 配置，默认关闭）
      const mustKeywords = Array.isArray(getCfg()?.mustKeepKeywords)
        ? getCfg().mustKeepKeywords.map((k) => String(k || '').trim()).filter(Boolean).slice(0, 5)
        : [];
      if (isPrivate && mustKeywords.length) {
        let ro = null;
        try {
          ro = new DatabaseSync(sqliteMemory.dbPath, { readOnly: true });
          for (const kw of mustKeywords) {
            if (block.includes(kw)) continue;
            const mustRow = ro.prepare(
              'SELECT content FROM memory_facts WHERE archived = 0 AND content LIKE ? ORDER BY importance DESC, id ASC LIMIT 1'
            ).get(`%${kw}%`);
            if (mustRow?.content) {
              const mustLine = `- [核心必见] ${String(mustRow.content).trim()}`;
              block = block ? `${block}\n${mustLine}` : `【L1/L2 私聊与跨场景记忆召回】\n${mustLine}`;
            }
          }
        } catch {} finally {
          try { ro?.close(); } catch {}
        }
      }

      // 2) 群聊若 buildPromptInjection 未带出当前说话人画像，补充一行精简群友画像（绝不泄露私聊事实）
      if (!isPrivate && uid && !block.includes('画像]') && !block.includes('印象：')) {
        try {
          const profs = sqliteMemory.listProfiles({ limit: 200 }).filter((p) => String(p.userId) === uid);
          const pick = profs.find((p) => p.groupId === groupId) || profs.find((p) => p.groupId !== 'private') || profs[0];
          if (pick) {
            const parts = [];
            const nameStr = pick.nickname || (uid === ownerUid ? (getOwnerCallName() || '主人') : uid);
            parts.push(`[群友画像] ${nameStr} (QQ:${uid})`);
            if (pick.relation) parts.push(`关系:${pick.relation}`);
            const aff = Number(pick.affinity);
            if (Number.isFinite(aff)) {
              const stage = aff >= 80 ? '💗思慕' : aff >= 60 ? '💜亲密' : aff >= 40 ? '💚亲近' : aff >= 20 ? '😊熟悉' : aff >= 0 ? '🙂正常' : '💢不喜';
              parts.push(`好感:${Math.round(aff)}【${stage}】`);
            }
            if (pick.summary) parts.push(String(pick.summary).trim().slice(0, 140));
            const line = `- ${parts.join(' · ')}`;
            block = block ? `${block}\n${line}` : `【L1/L2 分层长期记忆召回】\n${line}`;
          }
        } catch {}
      }

      // 3) 群聊补充【本轮在场熟人与关系】（覆盖同场多位发言人 + member_relations 显式人物关系）
      if (!isPrivate) {
        const rosterUids = [uid, ...(Array.isArray(activeSpeakerUids) ? activeSpeakerUids : [])].filter(Boolean);
        const rosterBlock = renderActiveGroupRosterBlock({ groupId, activeUids: rosterUids, ownerUid });
        if (rosterBlock) {
          block = block ? `${block}\n\n${rosterBlock}` : rosterBlock;
        }
      }

      if (!block || typeof block !== 'string') return '';
      // 双保险红线：群聊场景下如果任何原因出现私聊标签，强硬剔除
      if (!isPrivate && /\[仅私聊\]|\[private\]|\[私聊\]/i.test(block)) {
        return block
          .split('\n')
          .filter((l) => !/\[仅私聊\]|\[private\]|\[私聊\]/i.test(l))
          .join('\n')
          .trim();
      }
      return block.trim();
    } catch {
      return '';
    }
  }

  function close() {
    if (nightlyTimer) {
      clearTimeout(nightlyTimer);
      nightlyTimer = null;
    }
    if (tideWatchTimer) {
      clearInterval(tideWatchTimer);
      tideWatchTimer = null;
    }
    try { sqliteMemory.close(); } catch {}
  }

  return {
    sqliteMemory,
    sharedMemory,
    sleepLlm,
    handleApiRequest,
    runSleepWithSemantic,
    rescheduleNightlySleep,
    recordChatMessage,
    syncFactFromLongMemory,
    syncFromTideOp,
    reconcileFromTideStore,
    renderSpeakerPortraitHint,
    close,
  };
}
