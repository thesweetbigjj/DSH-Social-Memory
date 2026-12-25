/**
 * Wiki 知识页合成、死信队列 (DLQ) 重放与整理水位线 (src/sqlite/wiki-dlq.js)
 */
import {
  rankByBm25,
} from '../bm25-search.js';
import {
  getAffectionBeijingDate,
} from '../affection-system.js';
import {
  filterEventsWithAntiFeedbackFirewall,
  extractInterestTagsFromTexts,
  sanitizeDisplayName,
  safeParseJsonArray,
} from './utils.js';

export function createWikiDlqModule(ctx) {
  const { db, log } = ctx;
  const isPrivateProfileGroupId = (...args) => ctx.api.isPrivateProfileGroupId(...args);
  const formatProfileScope = (...args) => ctx.api.formatProfileScope(...args);
  const expandQqCompatibleScopes = (...args) => ctx.api.expandQqCompatibleScopes(...args);
  const addFact = (...args) => ctx.api.addFact(...args);
  const saveGroupMemory = (...args) => ctx.api.saveGroupMemory(...args);
  const consolidateMemberAsync = (...args) => ctx.api.consolidateMemberAsync(...args);

  function upsertWikiPageRow({ wikiKey, kind, scope, title, markdown, factCount = 0, nowMs = Date.now() }) {
    if (ctx.closed || !wikiKey || !markdown) return false;
    db.prepare(`
      INSERT INTO memory_wiki(wiki_key, kind, scope, title, markdown, fact_count, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(wiki_key) DO UPDATE SET
        title = excluded.title,
        markdown = excluded.markdown,
        fact_count = excluded.fact_count,
        version = CASE WHEN memory_wiki.markdown <> excluded.markdown THEN memory_wiki.version + 1 ELSE memory_wiki.version END,
        updated_at = excluded.updated_at
    `).run(String(wikiKey), String(kind || 'group'), String(scope || 'global'), String(title || wikiKey), String(markdown), Number(factCount) || 0, nowMs);
    return true;
  }

  function synthesizeWikiPagesInTx(nowMs = Date.now(), maxPages = 40) {
    let updated = 0;
    // 1) 群组结构化 Wiki 页
    const groupScopes = db.prepare(`
      SELECT DISTINCT scope FROM memory_facts
      WHERE archived = 0 AND (scope LIKE 'group:%' OR scope LIKE 'qq:group:%' OR scope LIKE 'wechat:group:%')
      LIMIT ?
    `).all(Math.max(5, Math.floor(maxPages / 2))).map((r) => r.scope);
    for (const sc of groupScopes) {
      const facts = db.prepare(`
        SELECT category, content, importance, hits FROM memory_facts
        WHERE scope = ? AND archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
        ORDER BY importance DESC, hits DESC, updated_at DESC LIMIT 18
      `).all(sc);
      const gm = db.prepare(`SELECT summary FROM group_memories WHERE scope = ?`).get(sc);
      if (!facts.length && !gm?.summary) continue;
      const mdLines = [`# 群组知识页 (${sc})`, ''];
      if (gm?.summary) {
        mdLines.push('## 群聊氛围与近期摘要', String(gm.summary).trim(), '');
      }
      if (facts.length) {
        mdLines.push('## 核心沉淀事实');
        for (const f of facts) {
          mdLines.push(`- [${f.category || '其他'} · ★${f.importance}] ${f.content}`);
        }
        mdLines.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: `group:${sc}`,
        kind: 'group',
        scope: sc,
        title: `群组 Wiki · ${sc}`,
        markdown: mdLines.join('\n'),
        factCount: facts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    // 2) 活跃成员结构化 Wiki 页
    const topProfiles = db.prepare(`
      SELECT group_id, user_id, nickname, summary, dm_summary, tags_json, aliases_json, relation, affinity
      FROM member_profiles
      WHERE user_id <> '' AND (msg_count >= 2 OR summary <> '' OR dm_summary <> '')
      ORDER BY updated_at DESC LIMIT ?
    `).all(Math.max(8, Math.ceil(maxPages / 2)));
    for (const p of topProfiles) {
      const scopeKey = formatProfileScope(p.group_id, p.user_id);
      const isPriv = isPrivateProfileGroupId(p.group_id);
      const facts = isPriv
        ? db.prepare(`
            SELECT category, content, importance FROM memory_facts
            WHERE archived = 0 AND (owner_uid = ? OR scope = ?) AND COALESCE(visibility, 'public') = 'dm'
            ORDER BY importance DESC, updated_at DESC LIMIT 14
          `).all(p.user_id, scopeKey)
        : db.prepare(`
            SELECT category, content, importance FROM memory_facts
            WHERE archived = 0 AND owner_uid = ? AND COALESCE(visibility, 'public') <> 'dm'
            ORDER BY importance DESC, updated_at DESC LIMIT 14
          `).all(p.user_id);
      const tags = safeParseJsonArray(p.tags_json, 8);
      const aliases = safeParseJsonArray(p.aliases_json, 8);
      const summaryTxt = String((isPriv ? p.dm_summary : p.summary) || p.summary || '').trim();
      if (!facts.length && !summaryTxt && !tags.length) continue;
      const display = p.nickname || p.user_id;
      const md = [
        `# 人物档案 Wiki · ${display} (${p.user_id})`,
        '',
        `- **作用域**: ${scopeKey}`,
        p.relation ? `- **关系定位**: ${p.relation}` : '',
        aliases.length ? `- **常用称呼**: ${aliases.join('、')}` : '',
        tags.length ? `- **兴趣标签**: ${tags.join(' / ')}` : '',
        `- **当前好感度**: ${Number(p.affinity) || 0}`,
        '',
      ].filter(Boolean);
      if (summaryTxt) md.push('## 画像综述', summaryTxt, '');
      if (facts.length) {
        md.push('## 已核验长期事实');
        for (const f of facts) md.push(`- [${f.category || '其他'} · ★${f.importance}] ${f.content}`);
        md.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: `member:${p.group_id}:${p.user_id}`,
        kind: 'member',
        scope: scopeKey,
        title: `成员 Wiki · ${display}`,
        markdown: md.join('\n'),
        factCount: facts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    // 3) 猫的记忆 0-Token 每日轻量日记页（若该会话当日尚未生成 LLM 日记，自动汇总当日活跃发言热词与新事实）
    const dayWindowStart = nowMs - 24 * 3600_000;
    const todayStr = getAffectionBeijingDate(nowMs);
    const activeDayScopes = db.prepare(`
      SELECT scope, COUNT(*) AS cnt FROM raw_events
      WHERE created_at >= ? AND is_self = 0 AND (
        scope LIKE 'group:%' OR scope LIKE 'private:%'
        OR scope LIKE 'qq:group:%' OR scope LIKE 'qq:private:%'
        OR scope LIKE 'wechat:group:%' OR scope LIKE 'wechat:private:%'
      )
      GROUP BY scope
      HAVING cnt >= 6
      ORDER BY cnt DESC LIMIT 6
    `).all(dayWindowStart);
    for (const row of activeDayScopes) {
      const sc = String(row.scope || '').trim();
      if (!sc) continue;
      const diaryKey = `diary:${sc}:${todayStr}`;
      const existingDiary = db.prepare(`SELECT wiki_key, markdown FROM memory_wiki WHERE wiki_key = ?`).get(diaryKey);
      if (existingDiary && String(existingDiary.markdown || '').includes('<!-- llm-diary -->')) {
        continue;
      }
      const evs = db.prepare(`
        SELECT nickname, user_id, text FROM raw_events
        WHERE scope = ? AND created_at >= ? AND is_self = 0
        ORDER BY created_at DESC LIMIT 80
      `).all(sc, dayWindowStart);
      const speakers = [...new Set(evs.map((e) => sanitizeDisplayName(e.nickname, 24) || e.user_id).filter(Boolean))].slice(0, 8);
      const hotTags = extractInterestTagsFromTexts(evs.map((e) => e.text), 6);
      const isPriv = /^(?:(?:qq|wechat):)?private:/i.test(sc);
      const dayFacts = db.prepare(`
        SELECT category, content FROM memory_facts
        WHERE scope = ? AND archived = 0 AND updated_at >= ?
          AND (${isPriv ? '1 = 1' : "COALESCE(visibility, 'public') <> 'dm'"})
        ORDER BY importance DESC, updated_at DESC LIMIT 8
      `).all(sc, dayWindowStart);
      const md = [
        `# ${todayStr} · ${isPriv ? '私聊日记' : '群聊日常纪要'} (${sc})`,
        '',
        `- **活跃发言**: ${evs.length} 条（${speakers.length ? `主要参与：${speakers.join('、')}` : '日常互动'}）`,
        hotTags.length ? `- **高频话题词**: ${hotTags.join(' / ')}` : '',
        '',
      ].filter(Boolean);
      if (dayFacts.length > 0) {
        md.push('## 当日沉淀事实');
        for (const df of dayFacts) md.push(`- [${df.category || '记录'}] ${df.content}`);
        md.push('');
      }
      if (upsertWikiPageRow({
        wikiKey: diaryKey,
        kind: 'diary',
        scope: sc,
        title: `${todayStr} · ${isPriv ? '私聊日记' : '群聊纪要'} (${sc})`,
        markdown: md.join('\n'),
        factCount: dayFacts.length,
        nowMs,
      })) {
        updated += 1;
      }
    }
    return updated;
  }

  function enqueueDlq({
    taskType = 'sleep_scope_llm',
    scope = '',
    groupId = '',
    userId = '',
    payload = {},
    errorMessage = '',
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return { ok: false };
    try {
      const res = db.prepare(`
        INSERT INTO memory_dlq(task_type, scope, group_id, user_id, payload_json, error_message, retry_count, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?)
      `).run(
        String(taskType || 'sleep_scope_llm').slice(0, 48),
        String(scope || '').slice(0, 96),
        String(groupId || '').slice(0, 64),
        String(userId || '').slice(0, 64),
        JSON.stringify(payload ?? {}),
        String(errorMessage || 'unknown error').slice(0, 500),
        nowMs,
        nowMs,
      );
      return { ok: true, id: Number(res.lastInsertRowid) };
    } catch (err) {
      log(`[memory-sqlite] 写入 DLQ 死信队列失败: ${err?.message ?? err}`);
      return { ok: false };
    }
  }

  function listDlq({ status = 'pending', limit = 50 } = {}) {
    if (ctx.closed) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const cleanSt = String(status || '').trim();
    const rows = (!cleanSt || cleanSt === 'all')
      ? db.prepare(`SELECT * FROM memory_dlq ORDER BY id DESC LIMIT ?`).all(cap)
      : db.prepare(`SELECT * FROM memory_dlq WHERE status = ? ORDER BY id DESC LIMIT ?`).all(cleanSt, cap);
    return rows.map((r) => {
      let payload = {};
      try { payload = JSON.parse(r.payload_json || '{}'); } catch {}
      return {
        id: Number(r.id),
        taskType: r.task_type,
        scope: r.scope,
        groupId: r.group_id,
        userId: r.user_id,
        errorMessage: r.error_message,
        retryCount: Number(r.retry_count) || 0,
        status: r.status,
        createdAt: Number(r.created_at) || 0,
        updatedAt: Number(r.updated_at) || 0,
        payload,
      };
    });
  }

  function getDlqStats() {
    if (ctx.closed) return { pending: 0, replayed: 0, discarded: 0, wikiPages: 0 };
    const rows = db.prepare(`SELECT status, COUNT(*) AS cnt FROM memory_dlq GROUP BY status`).all();
    const out = { pending: 0, replayed: 0, discarded: 0, wikiPages: 0 };
    for (const r of rows) out[r.status] = Number(r.cnt) || 0;
    const wk = db.prepare(`SELECT COUNT(*) AS cnt FROM memory_wiki`).get();
    out.wikiPages = Number(wk?.cnt) || 0;
    return out;
  }

  function discardDlqItem(id, nowMs = Date.now()) {
    if (ctx.closed) return false;
    const res = db.prepare(`UPDATE memory_dlq SET status = 'discarded', updated_at = ? WHERE id = ?`).run(nowMs, Number(id));
    return (Number(res.changes) || 0) > 0;
  }

  async function replayDlqItem(id, { llmConsolidate = null, llmMemberConsolidate = null, nowMs = Date.now() } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed' };
    const row = db.prepare(`SELECT * FROM memory_dlq WHERE id = ?`).get(Number(id));
    if (!row) return { ok: false, error: 'dlq_item_not_found' };
    let payload = {};
    try { payload = JSON.parse(row.payload_json || '{}'); } catch {}

    try {
      let factsAdded = 0;
      if (row.task_type === 'sleep_scope_llm') {
        if (typeof llmConsolidate !== 'function') throw new Error('llmConsolidate 未配置');
        const sc = row.scope || payload.scope || '';
        const fw = filterEventsWithAntiFeedbackFirewall(payload.events || []);
        const out = await llmConsolidate({ scope: sc, events: fw.events });
        const privM = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(sc);
        const isPriv = Boolean(privM);
        const ownerUid = privM ? privM[1] : '';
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
          if (added.ok && !added.merged) factsAdded += 1;
        }
        if (!isPriv && out?.summary) saveGroupMemory({ scope: sc, summary: out.summary, nowMs });
        if (payload.maxEventId > 0) {
          setWatermark(sc, { lastEventId: payload.maxEventId, lastEventTs: payload.maxEventTs || nowMs, nowMs });
        }
      } else if (row.task_type === 'member_consolidate_llm') {
        const fn = llmMemberConsolidate || llmConsolidate;
        if (typeof fn !== 'function') throw new Error('llmMemberConsolidate 未配置');
        const cr = await consolidateMemberAsync({
          groupId: row.group_id || payload.groupId,
          userId: row.user_id || payload.userId,
          nowMs,
          llmConsolidate: fn,
          recordDlqOnError: false,
        });
        if (cr?.llmFallbackReason) throw new Error(cr.llmFallbackReason);
        factsAdded = Number(cr?.factsAdded) || 0;
      } else {
        throw new Error(`未知 DLQ 任务类型: ${row.task_type}`);
      }

      db.prepare(`
        UPDATE memory_dlq SET status = 'replayed', retry_count = retry_count + 1, error_message = '', updated_at = ?
        WHERE id = ?
      `).run(nowMs, Number(id));
      return { ok: true, id: Number(id), factsAdded };
    } catch (err) {
      const msg = String(err?.message ?? err).slice(0, 500);
      db.prepare(`
        UPDATE memory_dlq SET retry_count = retry_count + 1, error_message = ?, updated_at = ?
        WHERE id = ?
      `).run(msg, nowMs, Number(id));
      return { ok: false, id: Number(id), error: msg };
    }
  }

  async function replayAllPendingDlq({ llmConsolidate = null, llmMemberConsolidate = null, limit = 20, nowMs = Date.now() } = {}) {
    const items = listDlq({ status: 'pending', limit });
    let replayed = 0;
    let failed = 0;
    const results = [];
    for (const item of items) {
      const r = await replayDlqItem(item.id, { llmConsolidate, llmMemberConsolidate, nowMs });
      results.push(r);
      if (r.ok) replayed += 1;
      else failed += 1;
    }
    return { ok: true, total: items.length, replayed, failed, results };
  }

  function getWikiPage(wikiKey) {
    if (ctx.closed) return null;
    const row = db.prepare(`SELECT * FROM memory_wiki WHERE wiki_key = ?`).get(String(wikiKey || '').trim());
    if (!row) return null;
    return {
      wikiKey: row.wiki_key,
      kind: row.kind,
      scope: row.scope,
      title: row.title,
      markdown: row.markdown,
      factCount: Number(row.fact_count) || 0,
      version: Number(row.version) || 1,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function listWikiPages({ scope = '', kind = '', query = '', includeGroupMembers = true, includeDm = undefined, limit = 50 } = {}) {
    if (ctx.closed) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const cleanScope = String(scope || '').trim();
    const cleanKind = String(kind || '').trim();
    const cleanQuery = String(query || '').trim();
    const isPrivScope = /^(?:(?:qq|wechat):)?private:/i.test(cleanScope);
    const allowDm = includeDm !== undefined ? Boolean(includeDm || isPrivScope) : (!cleanScope || isPrivScope);

    const clauses = [];
    const params = [];
    if (cleanScope) {
      const compatScopes = expandQqCompatibleScopes(cleanScope);
      const scopeHolders = compatScopes.map(() => '?').join(', ');
      const gm = /^(?:(qq|wechat):)?group:(\d+)$/i.exec(cleanScope);
      if (gm && includeGroupMembers !== false) {
        const isWc = (gm[1] || '').toLowerCase() === 'wechat';
        const memberPrefix = isWc ? `member:wechat:${gm[2]}:%` : `member:${gm[2]}:%`;
        clauses.push(`(scope IN (${scopeHolders}) OR wiki_key LIKE ?)`);
        params.push(...compatScopes, memberPrefix);
      } else {
        clauses.push(`scope IN (${scopeHolders})`);
        params.push(...compatScopes);
      }
    }
    if (cleanKind) {
      clauses.push('kind = ?');
      params.push(cleanKind);
    }
    if (!allowDm) {
      clauses.push("scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND wiki_key NOT LIKE 'member:private:%' AND wiki_key NOT LIKE 'member:wechat:private:%'");
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const fetchCap = cleanQuery ? Math.max(cap * 3, 120) : cap;
    const rows = db.prepare(`SELECT * FROM memory_wiki ${whereSql} ORDER BY updated_at DESC LIMIT ?`).all(...params, fetchCap);

    const mapped = rows.map((row) => ({
      wikiKey: row.wiki_key,
      kind: row.kind,
      scope: row.scope,
      title: row.title,
      markdown: row.markdown,
      factCount: Number(row.fact_count) || 0,
      version: Number(row.version) || 1,
      updatedAt: Number(row.updated_at) || 0,
    }));

    if (!cleanQuery || !mapped.length) {
      return mapped.slice(0, cap);
    }

    const qLow = cleanQuery.toLowerCase();
    const substrHits = [];
    const substrSet = new Set();
    for (const item of mapped) {
      if (`${item.title} ${item.wikiKey} ${item.markdown}`.toLowerCase().includes(qLow)) {
        substrHits.push(item);
        substrSet.add(item.wikiKey);
      }
    }
    const bm25Pool = mapped.filter((item) => !substrSet.has(item.wikiKey));
    const bm25Hits = rankByBm25(bm25Pool, cleanQuery, {
      getText: (it) => `${it.title} ${it.markdown}`,
      minScore: 0.08,
    }).map((r) => r.item);

    return [...substrHits, ...bm25Hits].slice(0, cap);
  }

  function rebuildWikiPages({ nowMs = Date.now(), maxPages = 60 } = {}) {
    if (ctx.closed) return 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      const n = synthesizeWikiPagesInTx(nowMs, maxPages);
      db.exec('COMMIT');
      return n;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  function getWatermark(scope = '') {
    if (ctx.closed) return null;
    const sc = String(scope || '').trim();
    if (!sc) return null;
    const compat = expandQqCompatibleScopes(sc);
    const holders = compat.map(() => '?').join(', ');
    const row = db.prepare(`
      SELECT * FROM memory_watermarks WHERE scope IN (${holders})
      ORDER BY last_event_id DESC LIMIT 1
    `).get(...compat);
    if (!row) return null;
    return {
      scope: row.scope,
      lastEventId: Number(row.last_event_id) || 0,
      lastEventTs: Number(row.last_event_ts) || 0,
      processedBatches: Number(row.processed_batches) || 0,
      updatedAt: Number(row.updated_at) || 0,
    };
  }

  function setWatermark(scope = '', { lastEventId = 0, lastEventTs = 0, incrementBatch = true, nowMs = Date.now() } = {}) {
    if (ctx.closed) return false;
    const sc = String(scope || '').trim();
    const evId = Math.max(0, Math.round(Number(lastEventId) || 0));
    if (!sc || evId <= 0) return false;
    const evTs = Math.max(0, Math.round(Number(lastEventTs) || 0));
    const inc = incrementBatch ? 1 : 0;
    db.prepare(`
      INSERT INTO memory_watermarks(scope, last_event_id, last_event_ts, processed_batches, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET
        last_event_id = MAX(memory_watermarks.last_event_id, excluded.last_event_id),
        last_event_ts = MAX(memory_watermarks.last_event_ts, excluded.last_event_ts),
        processed_batches = memory_watermarks.processed_batches + ?,
        updated_at = excluded.updated_at
    `).run(sc, evId, evTs, inc, nowMs, inc);
    return true;
  }

  function listWatermarks({ limit = 50 } = {}) {
    if (ctx.closed) return [];
    const cap = Math.min(200, Math.max(1, Math.round(Number(limit) || 50)));
    const rows = db.prepare(`SELECT * FROM memory_watermarks ORDER BY updated_at DESC LIMIT ?`).all(cap);
    return rows.map((r) => {
      const compat = expandQqCompatibleScopes(r.scope);
      const pendingEvents = Number(db.prepare(`
        SELECT COUNT(*) AS c FROM raw_events
        WHERE scope IN (${compat.map(() => '?').join(', ')}) AND id > ? AND is_self = 0
      `).get(...compat, r.last_event_id)?.c) || 0;
      return {
        scope: r.scope,
        lastEventId: Number(r.last_event_id) || 0,
        lastEventTs: Number(r.last_event_ts) || 0,
        processedBatches: Number(r.processed_batches) || 0,
        pendingEvents,
        updatedAt: Number(r.updated_at) || 0,
      };
    });
  }

  return {
    upsertWikiPageRow,
    synthesizeWikiPagesInTx,
    enqueueDlq,
    listDlq,
    getDlqStats,
    discardDlqItem,
    replayDlqItem,
    replayAllPendingDlq,
    getWikiPage,
    listWikiPages,
    rebuildWikiPages,
    getWatermark,
    setWatermark,
    listWatermarks,
  };
}
