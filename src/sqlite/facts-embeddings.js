/**
 * L1 记忆事实 CRUD、冲突记录与语义向量嵌入管理 (src/sqlite/facts-embeddings.js)
 */
import {
  evaluateFirstEraProtection,
} from '../bm25-search.js';
import {
  BOT_SELF_SPECULATION_RE,
  passesMemoryQualityGate,
  jaccardBigram,
} from './utils.js';

export function createFactsEmbeddingsModule(ctx) {
  const { db } = ctx;
  const { stmtSelectScopeFacts, stmtInsertFact, stmtBumpFact, stmtDeleteFact } = ctx.stmts;
  const { factVectors } = ctx.caches;
  const writeAudit = (...args) => ctx.api.writeAudit(...args);
  const upsertMemoryFactSegFts = (...args) => ctx.api.upsertMemoryFactSegFts(...args);
  const resolveOwnerQq = (...args) => ctx.api.resolveOwnerQq(...args);
  const resolveOwnerWechatId = (...args) => ctx.api.resolveOwnerWechatId(...args);
  const isOwnerMemoryFact = (...args) => ctx.api.isOwnerMemoryFact(...args);
  const resolveFirstOwnerAt = (...args) => ctx.api.resolveFirstOwnerAt(...args);
  const expandQqCompatibleScopes = (...args) => ctx.api.expandQqCompatibleScopes(...args);

  /**
   * 猫的记忆主动 `<lookup/>` 回想命中升温：
   * 仅在宿主执行主动回想检索命中时累加 hits 并刷新 updated_at，使模糊/残影记忆重新恢复鲜明，
   * 同时严格避免只读 WebUI 预览/诊断误改记忆热度。
   */
  function touchRecalledFacts(factIds = [], { nowMs = Date.now() } = {}) {
    if (ctx.closed) return { ok: false, touched: 0, ids: [] };
    const ids = [...new Set(
      (Array.isArray(factIds) ? factIds : [factIds])
        .map((x) => Number(x))
        .filter((n) => Number.isSafeInteger(n) && n > 0),
    )].slice(0, 20);
    if (ids.length === 0) return { ok: true, touched: 0, ids: [] };
    const ts = Number.isFinite(Number(nowMs)) && Number(nowMs) > 0 ? Math.round(Number(nowMs)) : Date.now();
    const holders = ids.map(() => '?').join(', ');
    const res = db.prepare(`
      UPDATE memory_facts
      SET hits = COALESCE(hits, 1) + 1,
          updated_at = MAX(COALESCE(updated_at, 0), ?)
      WHERE id IN (${holders}) AND archived = 0
    `).run(ts, ...ids);
    return { ok: true, touched: Number(res.changes) || 0, ids };
  }

  function maybeRecordConflict(newRow, candidates, nowMs = Date.now()) {
    let created = 0;
    const newOwner = String(newRow.owner_uid || '').trim();
    for (const row of candidates) {
      if (row.id === newRow.id) continue;
      if ((row.visibility || 'public') !== (newRow.visibility || 'public')) continue;
      const rowOwner = String(row.owner_uid || '').trim();
      if (newOwner !== rowOwner) continue;
      let reason = '';
      if (newRow.fact_key && row.fact_key && row.fact_key === newRow.fact_key && row.content !== newRow.content) {
        reason = `同属性键「${newRow.fact_key}」存在不同表述`;
      } else if (
        (() => {
          const sim = jaccardBigram(row.content, newRow.content);
          return sim >= 0.38 && sim < 0.78;
        })()
      ) {
        reason = '同范围内表述部分重叠，疑似状态变更或冲突';
      }
      if (!reason) continue;
      const a = Math.min(row.id, newRow.id);
      const b = Math.max(row.id, newRow.id);
      const dupConf = db.prepare(`
        SELECT 1 FROM memory_conflicts
        WHERE ((left_fact_id = ? AND right_fact_id = ?) OR (left_fact_id = ? AND right_fact_id = ?))
        LIMIT 1
      `).get(a, b, b, a);
      if (dupConf) continue;
      db.prepare(`
        INSERT INTO memory_conflicts(scope, owner_uid, fact_key, left_fact_id, right_fact_id, reason, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
      `).run(newRow.scope, newRow.owner_uid || row.owner_uid || '', newRow.fact_key || row.fact_key || '', a, b, reason, nowMs);
      created += 1;
      break;
    }
    return created;
  }

  function addFact({
    scope = 'global',
    kind = 'fact',
    category = '其他',
    factKey = '',
    eventDate = '',
    ownerUid = '',
    visibility = 'public',
    noInject = false,
    content = '',
    importance = 3,
    nowMs = Date.now(),
    source = '',
    autoSupersede = undefined,
    allowLong = false,
  } = {}) {
    if (ctx.closed) return { ok: false, reason: 'ctx.closed' };
    const clean = String(content ?? '').trim();
    if (source === 'bot_self' || /^\[Bot提问(?:参考|上下文)-/i.test(clean) || (kind === 'llm_sleep' && BOT_SELF_SPECULATION_RE.test(clean))) {
      return { ok: false, reason: 'rejected_by_anti_feedback_firewall' };
    }
    const cleanKindPreview = String(kind || 'fact').trim().slice(0, 24);
    const isLongDoc = Boolean(allowLong) || cleanKindPreview === 'document' || cleanKindPreview === 'session' || cleanKindPreview === 'note';
    if (!passesMemoryQualityGate(clean, { maxLen: isLongDoc ? 4096 : 500 })) {
      return { ok: false, reason: 'rejected_by_quality_gate' };
    }
    const scRaw = String(scope || 'global').trim() || 'global';
    const isDesktopPet = /^desktop:pet$/i.test(scRaw);
    const sc = isDesktopPet ? 'desktop:pet' : scRaw;
    const privM = /^(?:(?:qq|wechat):)?private:(\d+)$/i.exec(sc);
    const isPrivScope = isDesktopPet || Boolean(privM) || sc.startsWith('private:');
    const vis = (isPrivScope || String(visibility || 'public').trim() === 'dm') ? 'dm' : 'public';
    const noInj = noInject ? 1 : 0;
    const cleanKind = String(kind || 'fact').slice(0, 24);
    const cleanCat = String(category || '其他').trim().slice(0, 16) || '其他';
    const cleanKey = String(factKey || '').trim().slice(0, 48);
    const cleanDate = String(eventDate || '').trim().slice(0, 24);
    const rawOwner = String(ownerUid || '').trim();
    const fallbackOwner = privM ? privM[1] : (isDesktopPet ? resolveOwnerQq() : '');
    const cleanOwner = (rawOwner || fallbackOwner).slice(0, 48);
    const imp = Math.min(5, Math.max(1, Math.round(Number(importance) || 3)));
    const compatScopes = expandQqCompatibleScopes(sc);
    const existingRows = compatScopes.length === 1
      ? stmtSelectScopeFacts.all(compatScopes[0])
      : db.prepare(`
          SELECT * FROM memory_facts
          WHERE scope IN (${compatScopes.map(() => '?').join(', ')}) AND archived = 0
          ORDER BY updated_at DESC LIMIT 150
        `).all(...compatScopes);
    const activeOwnerQq = resolveOwnerQq();
    const activeOwnerWx = resolveOwnerWechatId();
    const seedOwner = activeOwnerQq || activeOwnerWx;
    let firstEraFlag = 0;
    if (seedOwner && isOwnerMemoryFact(sc, cleanOwner, activeOwnerQq, activeOwnerWx)) {
      const firstMeetAt = resolveFirstOwnerAt(activeOwnerQq, nowMs);
      if (firstMeetAt > 0) {
        const eraEval = evaluateFirstEraProtection({
          ownerQq: seedOwner,
          firstMeetAt,
          createdAt: nowMs,
          seed: `${cleanKey}|${clean}`,
        });
        if (eraEval.protected) firstEraFlag = 1;
      }
    }
    const existing = existingRows.filter(
      (r) => (r.visibility || 'public') === vis && String(r.owner_uid || '').trim() === cleanOwner,
    );
    for (const row of existing) {
      if (row.content === clean || (!isLongDoc && jaccardBigram(row.content, clean) >= 0.78)) {
        stmtBumpFact.run(imp, noInj, firstEraFlag, nowMs, row.id);
        return {
          ok: true,
          id: row.id,
          merged: true,
          firstEraProtected: Boolean(firstEraFlag || row.first_era),
        };
      }
    }
    const res = stmtInsertFact.run(sc, cleanKind, cleanCat, cleanKey, cleanDate, cleanOwner, vis, noInj, firstEraFlag, clean, imp, nowMs, nowMs);
    const newId = Number(res.lastInsertRowid);
    upsertMemoryFactSegFts(newId, clean, cleanKey);

    // 猫的记忆同 fact_key 即时新替旧（Supersede）：Agent / Sleep / LLM 画像归纳或显式 autoSupersede=true 时当场软归档旧条
    const shouldAutoSupersede = autoSupersede === true || (
      autoSupersede === undefined && (
        source === 'agent'
        || source === 'sleep_llm'
        || source === 'member_llm'
        || source === 'auto_supersede'
        || cleanKind === 'llm_sleep'
      )
    );
    const supersededIds = [];
    if (shouldAutoSupersede && cleanKey && !noInj) {
      for (const oldRow of existing) {
        if (Number(oldRow.no_inject) === 1) continue;
        if (oldRow.fact_key === cleanKey && oldRow.content !== clean && imp >= (Number(oldRow.importance) || 3) - 1) {
          const archRes = db.prepare(`
            UPDATE memory_facts SET archived = 1, superseded_by = ?, updated_at = ?
            WHERE id = ? AND archived = 0
          `).run(newId, nowMs, oldRow.id);
          if (archRes.changes > 0) {
            supersededIds.push(oldRow.id);
            try {
              db.prepare(`
                UPDATE memory_conflicts
                SET status = 'resolved', resolution = 'auto_supersede', resolved_at = ?
                WHERE status = 'pending' AND (left_fact_id = ? OR right_fact_id = ?)
              `).run(nowMs, oldRow.id, oldRow.id);
            } catch {}
            writeAudit(
              'supersede',
              'fact',
              sc,
              String(oldRow.id),
              `同键「${cleanKey}」旧记忆 #${oldRow.id} 被新记忆 #${newId} 即时取代`,
              nowMs,
            );
          }
        }
      }
    }

    const supersededSet = new Set(supersededIds);
    const remainingForConflict = supersededSet.size > 0
      ? existing.filter((r) => !supersededSet.has(r.id))
      : existing;
    const conflictCount = isLongDoc
      ? 0
      : maybeRecordConflict({
          id: newId,
          scope: sc,
          owner_uid: cleanOwner,
          fact_key: cleanKey,
          visibility: vis,
          content: clean,
        }, remainingForConflict, nowMs);
    writeAudit('add', 'fact', sc, String(newId), `${vis === 'dm' ? '[私聊]' : ''}[${cleanCat}] ${clean.slice(0, 80)}`, nowMs);
    return {
      ok: true,
      id: newId,
      merged: false,
      conflictCreated: conflictCount > 0,
      supersededIds,
      firstEraProtected: Boolean(firstEraFlag),
    };
  }

  function updateFact({
    id,
    content,
    category,
    kind,
    importance,
    factKey,
    eventDate,
    visibility,
    noInject,
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return { ok: false, reason: 'ctx.closed' };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false, reason: 'invalid_id' };
    const cur = db.prepare(`SELECT * FROM memory_facts WHERE id = ?`).get(numId);
    if (!cur) return { ok: false, reason: 'not_found' };
    const nextContent = content !== undefined ? String(content).trim() : cur.content;
    if (!passesMemoryQualityGate(nextContent)) return { ok: false, reason: 'rejected_by_quality_gate' };
    const nextCat = category !== undefined ? (String(category).trim().slice(0, 16) || '其他') : (cur.category || '其他');
    const nextKind = kind !== undefined ? (String(kind).trim().slice(0, 24) || 'fact') : (cur.kind || 'fact');
    const nextImp = importance !== undefined ? Math.min(5, Math.max(1, Math.round(Number(importance) || 3))) : cur.importance;
    const nextKey = factKey !== undefined ? String(factKey).trim().slice(0, 48) : (cur.fact_key || '');
    const nextDate = eventDate !== undefined ? String(eventDate).trim().slice(0, 24) : (cur.event_date || '');
    const isCurPriv = /^(?:(?:qq|wechat):)?private:/i.test(String(cur.scope || ''));
    const nextVis = isCurPriv
      ? 'dm'
      : (visibility !== undefined ? (String(visibility) === 'dm' ? 'dm' : 'public') : (cur.visibility || 'public'));
    const nextNoInject = noInject !== undefined ? (noInject ? 1 : 0) : (Number(cur.no_inject) ? 1 : 0);
    db.prepare(`
      UPDATE memory_facts SET content = ?, category = ?, kind = ?, importance = ?, fact_key = ?, event_date = ?, visibility = ?, no_inject = ?, updated_at = ?
      WHERE id = ?
    `).run(nextContent, nextCat, nextKind, nextImp, nextKey, nextDate, nextVis, nextNoInject, nowMs, numId);
    if (nextContent !== cur.content || nextKey !== (cur.fact_key || '')) {
      upsertMemoryFactSegFts(numId, nextContent, nextKey);
      if (nextContent !== cur.content) {
        try { db.prepare(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(numId); } catch {}
      }
    }
    writeAudit('update', 'fact', cur.scope, String(numId), `[${nextCat}] ${nextContent.slice(0, 80)}`, nowMs);
    return { ok: true, id: numId };
  }

  function archiveFact(id, nowMs = Date.now()) {
    if (ctx.closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepare(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = db.prepare(`UPDATE memory_facts SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0`).run(nowMs, numId);
    if (res.changes > 0 && cur) writeAudit('archive', 'fact', cur.scope, String(numId), cur.content.slice(0, 80), nowMs);
    return res.changes > 0;
  }

  function restoreFact(id, nowMs = Date.now()) {
    if (ctx.closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepare(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = db.prepare(`UPDATE memory_facts SET archived = 0, superseded_by = 0, updated_at = ? WHERE id = ? AND archived = 1`).run(nowMs, numId);
    if (res.changes > 0 && cur) writeAudit('restore', 'fact', cur.scope, String(numId), cur.content.slice(0, 80), nowMs);
    return res.changes > 0;
  }

  /**
   * 一键撤销「同键新替旧」：恢复被取代的旧记忆（清零 superseded_by），同时归档取代它的新记忆以防新旧冲突并存。
   */
  function undoSupersedeFact(id, nowMs = Date.now()) {
    if (ctx.closed) return { ok: false, reason: 'ctx.closed' };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false, reason: 'invalid_id' };
    const cur = db.prepare(`SELECT * FROM memory_facts WHERE id = ?`).get(numId);
    if (!cur) return { ok: false, reason: 'not_found' };
    const successorId = Number(cur.superseded_by) || 0;
    if (!cur.archived && successorId <= 0) {
      return { ok: false, reason: 'not_superseded' };
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`UPDATE memory_facts SET archived = 0, superseded_by = 0, updated_at = ? WHERE id = ?`).run(nowMs, numId);
      let archivedSuccessor = false;
      if (successorId > 0) {
        const sRes = db.prepare(`UPDATE memory_facts SET archived = 1, updated_at = ? WHERE id = ? AND archived = 0`).run(nowMs, successorId);
        archivedSuccessor = sRes.changes > 0;
      }
      db.exec('COMMIT');
      writeAudit(
        'undo_supersede',
        'fact',
        cur.scope,
        String(numId),
        `撤销取代：恢复旧记忆 #${numId}${successorId ? `，归档新记忆 #${successorId}` : ''}`,
        nowMs,
      );
      return {
        ok: true,
        id: numId,
        restoredId: numId,
        archivedSuccessorId: successorId,
        archivedSuccessor,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      return { ok: false, reason: err?.message ?? String(err) };
    }
  }

  function deleteFact(id) {
    if (ctx.closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const cur = db.prepare(`SELECT scope, content FROM memory_facts WHERE id = ?`).get(numId);
    const res = stmtDeleteFact.run(numId);
    try { db.prepare(`DELETE FROM memory_embeddings WHERE fact_id = ?`).run(numId); } catch {}
    try { db.prepare(`DELETE FROM memory_conflicts WHERE left_fact_id = ? OR right_fact_id = ?`).run(numId, numId); } catch {}
    if (res.changes > 0 && cur) writeAudit('delete', 'fact', cur.scope, String(numId), cur.content.slice(0, 80));
    return res.changes > 0;
  }

  function upsertFactEmbedding({ factId, model = '', vector = [], nowMs = Date.now() } = {}) {
    if (ctx.closed) return false;
    const fid = Number(factId);
    if (!Number.isSafeInteger(fid) || fid <= 0 || !Array.isArray(vector) || vector.length === 0) return false;
    const cleanVec = vector.map((n) => Number(Number(n).toFixed(6)) || 0);
    db.prepare(`
      INSERT INTO memory_embeddings(fact_id, model, dim, vector_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(fact_id) DO UPDATE SET
        model = excluded.model,
        dim = excluded.dim,
        vector_json = excluded.vector_json,
        updated_at = excluded.updated_at
    `).run(fid, String(model || '').slice(0, 100), cleanVec.length, JSON.stringify(cleanVec), Number(nowMs) || Date.now());
    // Timestamps may repeat when multiple updates land in the same millisecond.
    factVectors.delete(fid);
    return true;
  }

  function getEmbeddingStats(targetModel = '') {
    if (ctx.closed) return { totalFacts: 0, embeddedFacts: 0, missingFacts: 0, mismatchedFacts: 0, models: [] };
    const cleanTarget = String(targetModel || '').trim();
    const hasTarget = Boolean(cleanTarget && cleanTarget !== 'none');
    const totalFacts = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_facts WHERE archived = 0`).get()?.c) || 0;
    const embeddedFacts = Number(db.prepare(`
      SELECT COUNT(*) AS c FROM memory_embeddings e
      JOIN memory_facts f ON f.id = e.fact_id
      WHERE f.archived = 0
    `).get()?.c) || 0;
    const mismatchedFacts = hasTarget
      ? (Number(db.prepare(`
          SELECT COUNT(*) AS c FROM memory_embeddings e
          JOIN memory_facts f ON f.id = e.fact_id
          WHERE f.archived = 0 AND COALESCE(e.model, '') <> ?
        `).get(cleanTarget)?.c) || 0)
      : 0;
    const models = db.prepare(`
      SELECT e.model AS model, e.dim AS dim, COUNT(*) AS count
      FROM memory_embeddings e
      JOIN memory_facts f ON f.id = e.fact_id
      WHERE f.archived = 0
      GROUP BY e.model, e.dim
      ORDER BY count DESC
    `).all().map((r) => ({
      model: String(r.model || ''),
      dim: Number(r.dim) || 0,
      count: Number(r.count) || 0,
    }));
    return {
      totalFacts,
      embeddedFacts,
      missingFacts: Math.max(0, totalFacts - embeddedFacts),
      mismatchedFacts,
      ...(hasTarget ? { targetModel: cleanTarget, matchedFacts: Math.max(0, embeddedFacts - mismatchedFacts) } : {}),
      models,
    };
  }

  async function syncMissingEmbeddings({
    embedFn = null,
    modelName = '',
    limit = 200,
    includeMismatched = true,
    forceAll = false,
  } = {}) {
    if (ctx.closed || typeof embedFn !== 'function') {
      return { processed: 0, embedded: 0, upgraded: 0, failed: 0 };
    }
    const lim = Math.min(2000, Math.max(1, Math.round(Number(limit) || 200)));
    const cleanModel = String(modelName || '').trim();
    const checkMismatch = Boolean(includeMismatched && cleanModel && cleanModel !== 'none');
    let rows;
    if (forceAll) {
      rows = db.prepare(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0
        ORDER BY f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(lim);
    } else if (checkMismatch) {
      rows = db.prepare(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0 AND (e.fact_id IS NULL OR COALESCE(e.model, '') <> ?)
        ORDER BY CASE WHEN e.fact_id IS NULL THEN 0 ELSE 1 END, f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(cleanModel, lim);
    } else {
      rows = db.prepare(`
        SELECT f.id, f.content, e.model AS prev_model FROM memory_facts f
        LEFT JOIN memory_embeddings e ON f.id = e.fact_id
        WHERE f.archived = 0 AND e.fact_id IS NULL
        ORDER BY f.importance DESC, f.updated_at DESC
        LIMIT ?
      `).all(lim);
    }

    let embedded = 0;
    let upgraded = 0;
    let failed = 0;
    let lastError = '';
    for (const r of rows) {
      try {
        const vec = await embedFn(r.content);
        if (Array.isArray(vec) && vec.length > 0 && upsertFactEmbedding({ factId: r.id, model: cleanModel, vector: vec })) {
          embedded += 1;
          if (r.prev_model && r.prev_model !== cleanModel) upgraded += 1;
        } else {
          failed += 1;
          if (!lastError) lastError = 'Embedding 返回空向量';
        }
      } catch (err) {
        failed += 1;
        if (!lastError) lastError = String(err?.message ?? err).slice(0, 180);
      }
    }
    return {
      processed: rows.length,
      embedded,
      upgraded,
      failed,
      ...(lastError ? { lastError } : {}),
    };
  }

  function listConflicts({ status = 'pending', limit = 40 } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const st = String(status || 'pending').trim();
    const rows = st === 'all'
      ? db.prepare(`SELECT * FROM memory_conflicts ORDER BY created_at DESC, id DESC LIMIT ?`).all(lim)
      : db.prepare(`SELECT * FROM memory_conflicts WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ?`).all(st, lim);
    const getFact = db.prepare(`SELECT * FROM memory_facts WHERE id = ?`);
    return rows.map((c) => ({
      id: c.id,
      scope: c.scope,
      ownerUid: c.owner_uid,
      factKey: c.fact_key,
      reason: c.reason,
      status: c.status,
      resolution: c.resolution,
      createdAt: c.created_at,
      resolvedAt: c.resolved_at,
      leftFact: getFact.get(c.left_fact_id) || null,
      rightFact: getFact.get(c.right_fact_id) || null,
    }));
  }

  function resolveConflict({ id, resolution = 'keep_left', nowMs = Date.now() } = {}) {
    if (ctx.closed) return { ok: false };
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return { ok: false };
    const c = db.prepare(`SELECT * FROM memory_conflicts WHERE id = ?`).get(numId);
    if (!c) return { ok: false };
    const resMode = String(resolution || '').trim();
    if (resMode === 'keep_left') {
      archiveFact(c.right_fact_id, nowMs);
      try { db.prepare(`UPDATE memory_facts SET superseded_by = ? WHERE id = ?`).run(c.left_fact_id, c.right_fact_id); } catch {}
    } else if (resMode === 'keep_right') {
      archiveFact(c.left_fact_id, nowMs);
      try { db.prepare(`UPDATE memory_facts SET superseded_by = ? WHERE id = ?`).run(c.right_fact_id, c.left_fact_id); } catch {}
    } else if (resMode === 'archive_both') {
      archiveFact(c.left_fact_id, nowMs);
      archiveFact(c.right_fact_id, nowMs);
    } else if (resMode !== 'keep_both') {
      return { ok: false };
    }
    db.prepare(`
      UPDATE memory_conflicts SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?
    `).run(resMode, nowMs, numId);
    writeAudit('resolve', 'conflict', c.scope, String(numId), `冲突裁决: ${resMode}`, nowMs);
    return { ok: true, id: numId, resolution: resMode };
  }

  return {
    touchRecalledFacts,
    maybeRecordConflict,
    addFact,
    updateFact,
    archiveFact,
    restoreFact,
    undoSupersedeFact,
    deleteFact,
    upsertFactEmbedding,
    getEmbeddingStats,
    syncMissingEmbeddings,
    listConflicts,
    resolveConflict,
  };
}
