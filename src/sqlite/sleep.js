/**
 * 夜间 4 阶段 Sleep 离线记忆整理与积压冲刷 (src/sqlite/sleep.js)
 */
import {
  getAffectionBeijingDate,
} from '../affection-system.js';
import {
  filterEventsWithAntiFeedbackFirewall,
  jaccardBigram,
  isCleanTagToken,
  extractInterestTagsFromTexts,
  safeParseJsonArray,
} from './utils.js';

export function createSleepModule(ctx) {
  const { db, log, episodes } = ctx;
  const writeAudit = (...args) => ctx.api.writeAudit(...args);
  const syncOwnerFirstEraFactsInTx = (...args) => ctx.api.syncOwnerFirstEraFactsInTx(...args);
  const expandQqCompatibleScopes = (...args) => ctx.api.expandQqCompatibleScopes(...args);
  const maybeRecordConflict = (...args) => ctx.api.maybeRecordConflict(...args);
  const addFact = (...args) => ctx.api.addFact(...args);
  const syncMissingEmbeddings = (...args) => ctx.api.syncMissingEmbeddings(...args);
  const saveGroupMemory = (...args) => ctx.api.saveGroupMemory(...args);
  const upsertWikiPageRow = (...args) => ctx.api.upsertWikiPageRow(...args);
  const synthesizeWikiPagesInTx = (...args) => ctx.api.synthesizeWikiPagesInTx(...args);
  const enqueueDlq = (...args) => ctx.api.enqueueDlq(...args);
  const getWikiPage = (...args) => ctx.api.getWikiPage(...args);
  const rebuildWikiPages = (...args) => ctx.api.rebuildWikiPages(...args);
  const getWatermark = (...args) => ctx.api.getWatermark(...args);
  const setWatermark = (...args) => ctx.api.setWatermark(...args);

  /**
   * 夜间 4 阶段记忆巩固引擎（4-Phase Sleep Consolidation）：
   * - 阶段 1 (Deduplicate)：高相似度与同键重复碎片合并累加命中；
   * - 阶段 2 (Decay & Prune)：长周期未触达碎片权重温和衰减 + 30天低权重噪音清理 + L0 裁剪；
   * - 阶段 3 (Conflict Resolve)：对新旧跨度明显、置信权重占优的挂起冲突自动新替旧消解；
   * - 阶段 4 (Wiki Synthesis)：自动汇总沉淀结构化群组/人物/每日纪要 Markdown Wiki 知识页。
   */
  function runSleepConsolidation({ nowMs = Date.now(), maxRawEvents = 8000 } = {}) {
    if (ctx.closed) {
      return {
        mergedFacts: 0, prunedFacts: 0, decayedFacts: 0, resolvedConflicts: 0,
        updatedProfiles: 0, wikiPagesUpdated: 0, trimmedEvents: 0,
      };
    }
    episodes.consolidate(nowMs);
    let mergedFacts = 0;
    let prunedFacts = 0;
    let decayedFacts = 0;
    let resolvedConflicts = 0;
    let updatedProfiles = 0;
    let wikiPagesUpdated = 0;
    let trimmedEvents = 0;

    db.exec('BEGIN IMMEDIATE');
    try {
      // 阶段 1：合并同一 scope + visibility 下高相似度重复事实
      const scopes = db.prepare(`SELECT DISTINCT scope FROM memory_facts WHERE archived = 0`).all().map((r) => r.scope);
      for (const sc of scopes) {
        const rows = db.prepare(`
          SELECT * FROM memory_facts WHERE scope = ? AND archived = 0
          ORDER BY importance DESC, hits DESC, updated_at DESC
        `).all(sc);
        const kept = [];
        for (const r of rows) {
          if (Number(r.no_inject) === 1 || String(r.kind || '') === 'tide_legacy') {
            kept.push(r);
            continue;
          }
          const dup = kept.find(
            (k) => String(k.kind || '') !== 'tide_legacy'
              && (k.visibility || 'public') === (r.visibility || 'public')
              && String(k.owner_uid || '').trim() === String(r.owner_uid || '').trim()
              && jaccardBigram(k.content, r.content) >= 0.78,
          );
          if (dup) {
            db.prepare(`
              UPDATE memory_facts
              SET hits = hits + ?,
                  first_era = MAX(COALESCE(first_era, 0), ?),
                  created_at = CASE WHEN created_at > 0 AND ? > 0 THEN MIN(created_at, ?) ELSE MAX(created_at, ?) END,
                  updated_at = MAX(updated_at, ?)
              WHERE id = ?
            `).run(r.hits, Number(r.first_era) || 0, r.created_at, r.created_at, r.created_at, r.updated_at, dup.id);
            db.prepare(`DELETE FROM memory_facts WHERE id = ?`).run(r.id);
            try { db.prepare(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(r.id); } catch {}
            mergedFacts += 1;
          } else {
            kept.push(r);
          }
        }
      }

      // 阶段 2：初遇保护对齐（已按永不自动遗忘策略永久禁用 21 天降权与 30 天物理删记忆，decayedFacts/prunedFacts 恒为 0）
      syncOwnerFirstEraFactsInTx();

      try {
        db.prepare(`DELETE FROM memory_conflicts WHERE left_fact_id NOT IN (SELECT id FROM memory_facts) OR right_fact_id NOT IN (SELECT id FROM memory_facts)`).run();
      } catch {}

      // 阶段 3：陈旧挂起冲突自动消解（新事实比旧事实晚 >=7 天且重要性不低于旧事实，自动采纳新事实并记录 superseded_by）
      const pendingConflicts = db.prepare(`
        SELECT c.id, c.scope, c.left_fact_id, c.right_fact_id,
               l.importance AS l_imp, l.hits AS l_hits, l.updated_at AS l_ts,
               r.importance AS r_imp, r.hits AS r_hits, r.updated_at AS r_ts
        FROM memory_conflicts c
        JOIN memory_facts l ON l.id = c.left_fact_id
        JOIN memory_facts r ON r.id = c.right_fact_id
        WHERE c.status = 'pending' AND l.archived = 0 AND r.archived = 0
        LIMIT 50
      `).all();
      const MIN_SUPERSEDE_GAP_MS = 7 * 24 * 60 * 60 * 1000;
      for (const cf of pendingConflicts) {
        const rNewer = (Number(cf.r_ts) - Number(cf.l_ts)) >= MIN_SUPERSEDE_GAP_MS && Number(cf.r_imp) >= Number(cf.l_imp);
        const lNewer = (Number(cf.l_ts) - Number(cf.r_ts)) >= MIN_SUPERSEDE_GAP_MS && Number(cf.l_imp) >= Number(cf.r_imp);
        if (rNewer || lNewer) {
          const dropId = rNewer ? cf.left_fact_id : cf.right_fact_id;
          const keepId = rNewer ? cf.right_fact_id : cf.left_fact_id;
          const resLabel = rNewer ? 'auto_keep_right' : 'auto_keep_left';
          db.prepare(`UPDATE memory_facts SET archived = 1, superseded_by = ?, updated_at = ? WHERE id = ?`).run(keepId, nowMs, dropId);
          db.prepare(`UPDATE memory_conflicts SET status = ?, resolved_at = ? WHERE id = ?`).run(resLabel, nowMs, cf.id);
          resolvedConflicts += 1;
        }
      }

      // 根据 L0 最近非自身对话提炼群友高频兴趣标签补充到 L2 画像
      const activeMembers = db.prepare(`
        SELECT DISTINCT group_id, user_id FROM raw_events
        WHERE is_self = 0 AND group_id <> '' AND user_id <> ''
        ORDER BY created_at DESC LIMIT 80
      `).all();
      for (const pair of activeMembers) {
        const msgs = db.prepare(`
          SELECT text FROM raw_events WHERE group_id = ? AND user_id = ? AND is_self = 0
          ORDER BY created_at DESC LIMIT 60
        `).all(pair.group_id, pair.user_id).map((m) => m.text);
        const tags = extractInterestTagsFromTexts(msgs, 5);
        const cur = db.prepare(`SELECT nickname, tags_json, aliases_json FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(pair.group_id, pair.user_id);
        if (cur) {
          const cleanOld = safeParseJsonArray(cur.tags_json, 8).filter((t) => isCleanTagToken(t));
          const mergedTags = [...new Set([...cleanOld, ...tags])].slice(0, 6);
          if (JSON.stringify(mergedTags) !== (cur.tags_json || '[]')) {
            db.prepare(`UPDATE member_profiles SET tags_json = ?, updated_at = ? WHERE group_id = ? AND user_id = ?`)
              .run(JSON.stringify(mergedTags), nowMs, pair.group_id, pair.user_id);
            updatedProfiles += 1;
          }
        }
      }

      // 阶段 4：自动汇总生成人物 / 群组 / 日记结构化 Markdown Wiki 知识页
      wikiPagesUpdated = synthesizeWikiPagesInTx(nowMs, 40);

      // 裁剪过旧的 L0 原始流，保留最近 maxRawEvents 条，且严禁裁掉各 scope 水位线之后尚未整理的新消息
      const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM raw_events`).get();
      const total = Number(cntRow?.cnt) || 0;
      const keepLimit = Math.max(200, Number(maxRawEvents) || 3000);
      if (total > keepLimit) {
        const cutoffRow = db.prepare(`
          SELECT id FROM raw_events ORDER BY id DESC LIMIT 1 OFFSET ?
        `).get(keepLimit - 1);
        if (cutoffRow?.id) {
          const trimRes = db.prepare(`
            DELETE FROM raw_events
            WHERE id < ?
              AND (
                NOT EXISTS (SELECT 1 FROM memory_watermarks w WHERE w.scope = raw_events.scope)
                OR id <= (SELECT w.last_event_id FROM memory_watermarks w WHERE w.scope = raw_events.scope)
              )
          `).run(cutoffRow.id);
          trimmedEvents += Number(trimRes.changes) || 0;
        }
      }

      db.prepare(`
        INSERT INTO sleep_runs(ran_at, merged_facts, pruned_facts, updated_profiles, trimmed_events)
        VALUES (?, ?, ?, ?, ?)
      `).run(nowMs, mergedFacts, prunedFacts, updatedProfiles, trimmedEvents);

      try {
        db.prepare(`DELETE FROM memory_embeddings WHERE fact_id NOT IN (SELECT id FROM memory_facts)`).run();
      } catch {}

      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    log(`[memory-sqlite] 夜间 4 阶段 Sleep 整理完成: 合并=${mergedFacts}, 衰减=${decayedFacts}, 清理=${prunedFacts}, 消解冲突=${resolvedConflicts}, 画像=${updatedProfiles}, Wiki=${wikiPagesUpdated}, 裁剪L0=${trimmedEvents}`);
    return {
      ranAt: nowMs,
      mergedFacts,
      prunedFacts,
      decayedFacts,
      resolvedConflicts,
      updatedProfiles,
      wikiPagesUpdated,
      trimmedEvents,
    };
  }

  async function runSleepConsolidationAsync({
    nowMs = Date.now(),
    maxRawEvents = 8000,
    llmConsolidate = null,
    embedFn = null,
    embedModel = '',
    maxScopes = 4,
    batchSize = 45,
    maxBatchesPerScope = 2,
    offThreadSanitizeFn = null,
  } = {}) {
    const base = runSleepConsolidation({ nowMs, maxRawEvents });
    if (ctx.closed) {
      return {
        ...base,
        llmFactsAdded: 0,
        llmScopesProcessed: 0,
        watermarkBatchesAdvanced: 0,
        diariesUpdated: 0,
        embeddingsSynced: 0,
        dlqEnqueued: 0,
        firewallDropped: 0,
      };
    }

    let llmFactsAdded = 0;
    let llmScopesProcessed = 0;
    let watermarkBatchesAdvanced = 0;
    let diariesUpdated = 0;
    let dlqEnqueued = 0;
    let firewallDropped = 0;

    if (typeof llmConsolidate === 'function') {
      const firstRunWindowMs = nowMs - 7 * 24 * 60 * 60 * 1000;
      const scopeCap = Math.min(10, Math.max(1, Math.round(Number(maxScopes) || 4)));
      const sliceLimit = Math.min(120, Math.max(15, Math.round(Number(batchSize) || 60)));
      const batchCap = Math.min(5, Math.max(1, Math.round(Number(maxBatchesPerScope) || 2)));

      const candidateScopes = db.prepare(`
        SELECT r.scope,
               COALESCE(w.last_event_id, 0) AS wm_id,
               COUNT(*) AS pending_cnt
        FROM raw_events r
        LEFT JOIN memory_watermarks w ON w.scope = r.scope
        WHERE r.is_self = 0
          AND r.id > COALESCE(w.last_event_id, 0)
          AND (COALESCE(w.last_event_id, 0) > 0 OR r.created_at >= ?)
          AND (
            r.scope LIKE 'group:%' OR r.scope LIKE 'private:%'
            OR r.scope LIKE 'qq:group:%' OR r.scope LIKE 'qq:private:%'
            OR r.scope LIKE 'wechat:group:%' OR r.scope LIKE 'wechat:private:%'
          )
        GROUP BY r.scope
        HAVING pending_cnt >= 4
        ORDER BY pending_cnt DESC
        LIMIT ?
      `).all(firstRunWindowMs, scopeCap);

      for (const row of candidateScopes) {
        const sc = String(row.scope || '').trim();
        if (!sc) continue;
        let cursorId = Math.max(Number(row.wm_id) || 0, getWatermark(sc)?.lastEventId || 0);
        if (cursorId <= 0) {
          const anchor = db.prepare(`
            SELECT id FROM raw_events
            WHERE scope = ? AND created_at >= ?
            ORDER BY id DESC LIMIT 1 OFFSET 239
          `).get(sc, firstRunWindowMs);
          if (anchor?.id) cursorId = Math.max(0, Number(anchor.id) - 1);
        }

        let scopeProcessed = false;
        for (let bIdx = 0; bIdx < batchCap; bIdx += 1) {
          const rawEvents = db.prepare(`
            SELECT id, user_id AS userId, nickname, text, is_self AS isSelf, created_at AS createdAt
            FROM raw_events
            WHERE scope = ? AND id > ? AND (? > 0 OR created_at >= ?)
            ORDER BY id ASC
            LIMIT ?
          `).all(sc, cursorId, cursorId, firstRunWindowMs, sliceLimit);

          if (!rawEvents.length) break;
          const nonSelfInSlice = rawEvents.filter((e) => !e.isSelf).length;
          // A long run of self messages must not permanently block later human messages.
          if (nonSelfInSlice < (bIdx === 0 ? 4 : 3) && rawEvents.length < sliceLimit) break;

          const maxEventId = Number(rawEvents[rawEvents.length - 1].id) || 0;
          const maxEventTs = Number(rawEvents[rawEvents.length - 1].createdAt) || nowMs;

          let events = [];
          if (typeof offThreadSanitizeFn === 'function') {
            try {
              const off = await offThreadSanitizeFn(rawEvents);
              events = Array.isArray(off?.events) ? off.events : [];
              firewallDropped += Number(off?.strippedSelfSpeculation) || 0;
            } catch {
              const fw = filterEventsWithAntiFeedbackFirewall(rawEvents);
              events = fw.events;
              firewallDropped += fw.droppedBotMessages;
            }
          } else {
            const fw = filterEventsWithAntiFeedbackFirewall(rawEvents);
            events = fw.events;
            firewallDropped += fw.droppedBotMessages;
          }
          if (!events.some((e) => !e.isSelf)) {
            setWatermark(sc, { lastEventId: maxEventId, lastEventTs: maxEventTs, nowMs });
            cursorId = maxEventId;
            continue;
          }

          try {
            const out = await llmConsolidate({ scope: sc, events });
            if (!scopeProcessed) {
              llmScopesProcessed += 1;
              scopeProcessed = true;
            }
            const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(sc);
            const isPriv = Boolean(privM);
            const ownerUid = privM ? privM[1] : '';
            const batchFacts = [];
            for (const f of (Array.isArray(out?.facts) ? out.facts : [])) {
              const added = addFact({
                scope: sc,
                kind: 'llm_sleep',
                source: 'sleep_llm',
                category: f.category || '其他',
                factKey: f.factKey || '',
                ownerUid: f.ownerUid || ownerUid,
                visibility: isPriv ? 'dm' : 'public',
                content: f.content,
                importance: f.importance || 3,
                nowMs,
              });
              if (added.ok && !added.merged) llmFactsAdded += 1;
              if (added.ok && f.content) batchFacts.push(f);
            }
            if (!isPriv && out?.summary) {
              saveGroupMemory({ scope: sc, summary: out.summary, nowMs });
            }

            if (out?.summary || batchFacts.length > 0) {
              const diaryDate = getAffectionBeijingDate(maxEventTs || nowMs);
              const diaryKey = `diary:${sc}:${diaryDate}`;
              const prevDiary = getWikiPage(diaryKey);
              const sectionLines = [
                `<!-- llm-diary -->`,
                `# ${diaryDate} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
                '',
                out?.summary ? `## 阶段对话纪要\n${String(out.summary).trim()}\n` : '',
                batchFacts.length
                  ? `## 新提炼事实\n${batchFacts.map((bf) => `- [${bf.category || '记录'}${bf.factKey ? ` · ${bf.factKey}` : ''}] ${bf.content}`).join('\n')}\n`
                  : '',
              ].filter(Boolean);
              const mergedMd = (prevDiary && prevDiary.markdown && prevDiary.markdown.includes('<!-- llm-diary -->'))
                ? `${prevDiary.markdown.trim()}\n\n### 增量批次 (#${maxEventId})\n${out?.summary ? `${String(out.summary).trim()}\n` : ''}${batchFacts.map((bf) => `- ${bf.content}`).join('\n')}`.slice(0, 4000)
                : sectionLines.join('\n');
              if (upsertWikiPageRow({
                wikiKey: diaryKey,
                kind: 'diary',
                scope: sc,
                title: `${diaryDate} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
                markdown: mergedMd,
                factCount: (prevDiary?.factCount || 0) + batchFacts.length,
                nowMs,
              })) {
                diariesUpdated += 1;
              }
            }

            setWatermark(sc, { lastEventId: maxEventId, lastEventTs: maxEventTs, nowMs });
            watermarkBatchesAdvanced += 1;
            cursorId = maxEventId;
          } catch (err) {
            const errMsg = err?.message ?? String(err);
            const dlqRes = enqueueDlq({
              taskType: 'sleep_scope_llm',
              scope: sc,
              payload: { scope: sc, events, maxEventId, maxEventTs },
              errorMessage: errMsg,
              nowMs,
            });
            if (dlqRes.ok) dlqEnqueued += 1;
            log(`[memory-sqlite] Sleep LLM 归纳会话 ${sc} 失败，水位保持在 #${cursorId}，已转入 DLQ (#${dlqRes.id ?? '?'}): ${errMsg}`);
            break;
          }
        }
      }
      if (llmFactsAdded > 0 || diariesUpdated > 0) {
        try { rebuildWikiPages({ nowMs, maxPages: 30 }); } catch {}
      }
    }

    let embeddingsSynced = 0;
    if (typeof embedFn === 'function') {
      const syncRes = await syncMissingEmbeddings({ embedFn, modelName: embedModel, limit: 60 });
      embeddingsSynced = syncRes.embedded || 0;
    }

    return {
      ...base,
      llmFactsAdded,
      llmScopesProcessed,
      watermarkBatchesAdvanced,
      diariesUpdated,
      embeddingsSynced,
      dlqEnqueued,
      firewallDropped,
    };
  }

  function flushBacklog({ nowMs = Date.now() } = {}) {
    if (ctx.closed) return { ok: false };
    const sleep = runSleepConsolidation({ nowMs });
    let newConflicts = 0;
    const rawScopes = db.prepare(`SELECT DISTINCT scope FROM memory_facts WHERE archived = 0`).all()
      .map((r) => String(r.scope || '').trim())
      .filter(Boolean);
    const canonScopes = [...new Set(rawScopes.map((sc) => sc.replace(/^qq:(?=(?:group|private):)/i, '')))];
    for (const canonSc of canonScopes) {
      const compat = expandQqCompatibleScopes(canonSc);
      const rows = db.prepare(`
        SELECT * FROM memory_facts
        WHERE scope IN (${compat.map(() => '?').join(', ')}) AND archived = 0
        ORDER BY updated_at DESC LIMIT 120
      `).all(...compat);
      for (let i = 0; i < rows.length; i += 1) {
        newConflicts += maybeRecordConflict(rows[i], rows.slice(i + 1), nowMs);
      }
    }
    writeAudit('flush', 'system', 'global', 'all', `消化积压：更新画像 ${sleep.updatedProfiles}，新发现冲突 ${newConflicts}`, nowMs);
    return { ok: true, sleep, newConflicts };
  }

  return {
    runSleepConsolidation,
    runSleepConsolidationAsync,
    flushBacklog,
  };
}
