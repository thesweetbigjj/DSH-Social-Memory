/**
 * L0 原始事件写入（双向互动判定/被动升温）与历史消息检索 (src/sqlite/events-history.js)
 */
import {
  selectHybridMemories,
  tokenizeMultilingual,
} from '../bm25-search.js';
import {
  computeInactivityDecay,
  computeStreakBonus,
  getAffectionBeijingDate,
  resolveAffectionStage,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  TRIVIAL_NOISE_RE,
  sanitizeDisplayName,
} from './utils.js';

export function createEventsHistoryModule(ctx) {
  const { db, log } = ctx;
  const { stmtInsertEvent, stmtUpsertActivity } = ctx.stmts;
  const upsertRawEventSegFts = (...args) => ctx.api.upsertRawEventSegFts(...args);
  const resolveOwnerQq = (...args) => ctx.api.resolveOwnerQq(...args);
  const resolveOwnerWechatId = (...args) => ctx.api.resolveOwnerWechatId(...args);
  const isWechatGroupId = (...args) => ctx.api.isWechatGroupId(...args);
  const getIdentityCluster = (...args) => ctx.api.getIdentityCluster(...args);
  const buildClusterWhereSql = (...args) => ctx.api.buildClusterWhereSql(...args);
  const isMergedUser = (...args) => ctx.api.isMergedUser(...args);
  const resolveFirstOwnerAt = (...args) => ctx.api.resolveFirstOwnerAt(...args);
  const expandQqCompatibleScopes = (...args) => ctx.api.expandQqCompatibleScopes(...args);
  const validateHistoryScope = (...args) => ctx.api.validateHistoryScope(...args);
  const syncUserAffectionRows = (...args) => ctx.api.syncUserAffectionRows(...args);
  const insertAffectionLog = (...args) => ctx.api.insertAffectionLog(...args);

  function formatHistoryRow(row) {
    const ms = Number(row?.created_at) || 0;
    let timeText = '';
    if (ms > 0) {
      try {
        const d = new Date(ms);
        const pad = (n) => String(n).padStart(2, '0');
        timeText = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } catch {}
    }
    return {
      id: Number(row?.id) || 0,
      userId: String(row?.user_id || ''),
      nickname: sanitizeDisplayName(row?.nickname || '', 40) || String(row?.user_id || ''),
      text: String(row?.text || '').slice(0, 280),
      isSelf: Boolean(row?.is_self),
      createdAt: ms,
      timeText,
    };
  }

  function searchHistory({
    scope = '',
    query = '',
    sender = '',
    userId = '',
    afterTs = 0,
    beforeTs = 0,
    limit = 15,
    offset = 0,
  } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const q = String(query ?? '').trim();
    const cleanSender = String(sender ?? '').trim().slice(0, 40);
    const cleanUid = String(userId ?? '').trim().replace(/\D/g, '');
    const after = Math.max(0, Number(afterTs) || 0);
    const before = Math.max(0, Number(beforeTs) || 0);
    const lim = Math.min(50, Math.max(1, Math.round(Number(limit) || 15)));
    const off = Math.max(0, Math.round(Number(offset) || 0));

    const baseClauses = [`e.scope IN (${scopePlaceholders})`];
    const baseParams = [...compatScopes];
    if (cleanUid) {
      baseClauses.push('e.user_id = ?');
      baseParams.push(cleanUid);
    }
    if (cleanSender) {
      baseClauses.push("e.nickname LIKE ? ESCAPE '\\'");
      baseParams.push(`%${cleanSender.replace(/[\\%_]/g, '\\$&')}%`);
    }
    if (after > 0) {
      baseClauses.push('e.created_at >= ?');
      baseParams.push(after);
    }
    if (before > 0) {
      baseClauses.push('e.created_at <= ?');
      baseParams.push(before);
    }
    const baseWhere = baseClauses.join(' AND ');

    if (!q) {
      const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events e WHERE ${baseWhere}`).get(...baseParams)?.c) || 0;
      const rows = db.prepare(`
        SELECT e.* FROM raw_events e
        WHERE ${baseWhere}
        ORDER BY e.created_at DESC, e.id DESC
        LIMIT ? OFFSET ?
      `).all(...baseParams, lim, off);
      return {
        ok: true,
        scope: sc,
        query: '',
        total,
        hasMore: off + rows.length < total,
        nextOffset: off + rows.length,
        items: rows.map(formatHistoryRow),
      };
    }

    const pool = new Map();
    const ftsTokens = [...new Set(tokenizeMultilingual(q).filter((t) => t.length >= 2))].slice(0, 8);
    if (ftsTokens.length > 0) {
      const quotedTokens = ftsTokens.slice(0, 6).map((t) => `"${t.replace(/"/g, '')}"`);
      const orExpr = quotedTokens.join(' OR ');
      if (quotedTokens.length >= 2) {
        const andExpr = quotedTokens.join(' AND ');
        try {
          const segAndRows = db.prepare(`
            SELECT e.* FROM raw_events e
            JOIN raw_events_seg_fts seg ON e.id = seg.rowid
            WHERE raw_events_seg_fts MATCH ? AND ${baseWhere}
            ORDER BY e.created_at DESC, e.id DESC
            LIMIT 160
          `).all(andExpr, ...baseParams);
          for (const r of segAndRows) pool.set(r.id, r);
        } catch {}
      }
      try {
        const segOrRows = db.prepare(`
          SELECT e.* FROM raw_events e
          JOIN raw_events_seg_fts seg ON e.id = seg.rowid
          WHERE raw_events_seg_fts MATCH ? AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(orExpr, ...baseParams);
        for (const r of segOrRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
      try {
        const ftsRows = db.prepare(`
          SELECT e.* FROM raw_events e
          JOIN raw_events_fts fts ON e.id = fts.rowid
          WHERE raw_events_fts MATCH ? AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(orExpr, ...baseParams);
        for (const r of ftsRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    // 针对无空格连续中文长词（unicode61 切整串可能不中），补充子串 LIKE 召回兜底
    const likeFragments = [q, ...ftsTokens.filter((t) => /[\u4e00-\u9fff]/.test(t) || t.length >= 3)].slice(0, 4);
    if (likeFragments.length > 0) {
      const likeOr = likeFragments.map(() => "e.text LIKE ? ESCAPE '\\'").join(' OR ');
      const likeArgs = likeFragments.map((f) => `%${f.replace(/[\\%_]/g, '\\$&')}%`);
      try {
        const likeRows = db.prepare(`
          SELECT e.* FROM raw_events e
          WHERE (${likeOr}) AND ${baseWhere}
          ORDER BY e.created_at DESC, e.id DESC
          LIMIT 160
        `).all(...likeArgs, ...baseParams);
        for (const r of likeRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    const allMatched = [...pool.values()];
    if (!allMatched.length) {
      return { ok: true, scope: sc, query: q, total: 0, hasMore: false, nextOffset: off, items: [] };
    }

    const ranked = selectHybridMemories(allMatched, {
      queryText: q,
      limit: allMatched.length,
      getText: (r) => `${r.nickname ? r.nickname + ' ' : ''}${r.text || ''}`,
      getTime: (r) => Number(r.created_at) || 0,
    });
    const sliced = ranked.slice(off, off + lim);
    return {
      ok: true,
      scope: sc,
      query: q,
      total: ranked.length,
      hasMore: off + sliced.length < ranked.length,
      nextOffset: off + sliced.length,
      items: sliced.map(formatHistoryRow),
    };
  }

  function getHistoryContext({ scope = '', eventId, before = 6, after = 6 } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const anchorId = Number(eventId);
    if (!Number.isSafeInteger(anchorId) || anchorId <= 0) {
      return { ok: false, error: 'invalid_event_id', items: [] };
    }
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const anchor = db.prepare(`SELECT * FROM raw_events WHERE id = ? AND scope IN (${scopePlaceholders})`).get(anchorId, ...compatScopes);
    if (!anchor) {
      return { ok: false, error: 'event_not_found_in_scope', items: [] };
    }

    const rawBef = before === undefined || before === null || before === '' ? 6 : Number(before);
    const rawAft = after === undefined || after === null || after === '' ? 6 : Number(after);
    const befLim = Math.min(20, Math.max(0, Number.isFinite(rawBef) ? Math.round(rawBef) : 6));
    const aftLim = Math.min(20, Math.max(0, Number.isFinite(rawAft) ? Math.round(rawAft) : 6));
    const prevRows = befLim > 0
      ? db.prepare(`SELECT * FROM raw_events WHERE scope IN (${scopePlaceholders}) AND id < ? ORDER BY id DESC LIMIT ?`).all(...compatScopes, anchorId, befLim).reverse()
      : [];
    const nextRows = aftLim > 0
      ? db.prepare(`SELECT * FROM raw_events WHERE scope IN (${scopePlaceholders}) AND id > ? ORDER BY id ASC LIMIT ?`).all(...compatScopes, anchorId, aftLim)
      : [];

    return {
      ok: true,
      scope: sc,
      anchorId,
      items: [...prevRows, anchor, ...nextRows].map(formatHistoryRow),
    };
  }

  function listHistoryPage({ scope = '', beforeId = 0, beforeTs = 0, limit = 20 } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed', items: [] };
    const sc = validateHistoryScope(scope);
    if (!sc) return { ok: false, error: 'invalid_scope', items: [] };
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');

    const lim = Math.min(50, Math.max(1, Math.round(Number(limit) || 20)));
    const bId = Math.max(0, Math.round(Number(beforeId) || 0));
    const bTs = Math.max(0, Number(beforeTs) || 0);

    const clauses = [`scope IN (${scopePlaceholders})`];
    const params = [...compatScopes];
    if (bId > 0) {
      clauses.push('id < ?');
      params.push(bId);
    } else if (bTs > 0) {
      clauses.push('created_at < ?');
      params.push(bTs);
    }

    const rowsDesc = db.prepare(`
      SELECT * FROM raw_events
      WHERE ${clauses.join(' AND ')}
      ORDER BY id DESC
      LIMIT ?
    `).all(...params, lim + 1);

    const hasMore = rowsDesc.length > lim;
    const picked = hasMore ? rowsDesc.slice(0, lim) : rowsDesc;
    const asc = picked.reverse();
    return {
      ok: true,
      scope: sc,
      hasMore,
      oldestId: asc.length > 0 ? Number(asc[0].id) : 0,
      items: asc.map(formatHistoryRow),
    };
  }

  function recordEvent({
    scope = '',
    groupId = '',
    userId = '',
    nickname = '',
    text = '',
    isSelf = false,
    isDirectToBot = false,
    atBot = false,
    ts = Date.now(),
  } = {}) {
    if (ctx.closed) return;
    const cleanText = String(text ?? '').trim().slice(0, 600);
    if (!cleanText) return;
    const scRaw = String(scope || '').trim();
    const isDesktopPet = /^desktop:pet$/i.test(scRaw);
    const gm = /^(?:(?:qq|wechat):)?group:(\d+)/i.exec(scRaw);
    const pm = /^(?:(?:qq|wechat):)?private:(\d+)/i.exec(scRaw);
    const directToBot = Boolean(isDirectToBot || atBot || pm || isDesktopPet);
    const isWc = !isDesktopPet && (/^wechat:/i.test(scRaw) || isWechatGroupId(groupId));
    const rawGid = isDesktopPet ? '' : (String(groupId || '').replace(/\D/g, '') || (gm ? gm[1] : ''));
    let uid = String(userId || '').replace(/\D/g, '');
    const cleanName = sanitizeDisplayName(nickname, 40);
    if (!uid && cleanName) uid = `name:${cleanName}`;
    const now = Number(ts) || Date.now();
    const sc = isDesktopPet
      ? 'desktop:pet'
      : String(scope || (rawGid ? (isWc ? `wechat:group:${rawGid}` : `group:${rawGid}`) : (uid ? (isWc ? `wechat:private:${uid}` : `private:${uid}`) : 'global')));
    const profileGid = rawGid ? (isWc ? `wechat:${rawGid}` : rawGid) : (pm ? (isWc ? 'wechat:private' : 'private') : '');
    try {
      const evRes = stmtInsertEvent.run(sc, profileGid, uid, cleanName, cleanText, isSelf ? 1 : 0, now);
      upsertRawEventSegFts(evRes.lastInsertRowid, cleanName, cleanText);
      if (!isSelf && uid) {
        const curOwnerQq = resolveOwnerQq();
        const curOwnerWx = resolveOwnerWechatId();
        if ((!isWc && curOwnerQq && uid === curOwnerQq) || (isWc && curOwnerWx && uid === curOwnerWx)) {
          resolveFirstOwnerAt(curOwnerQq, now);
        }
      }
      if (!isSelf && profileGid && uid) {
        const wcFlag = isWechatGroupId(profileGid) ? 1 : 0;
        const mergedUser = isMergedUser(uid, Boolean(wcFlag));
        const clusterWhere = mergedUser
          ? buildClusterWhereSql(getIdentityCluster(uid, Boolean(wcFlag)).members, 'user_id', 'group_id')
          : null;
        const curRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid)
          || (clusterWhere
            ? db.prepare(`
                SELECT * FROM member_profiles
                WHERE ${clusterWhere.sql}
                ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC LIMIT 1
              `).get(...clusterWhere.args)
            : null);

        // 1. 长期未互动温和衰减（仅未锁定且启用时触发，信任度永不衰减）
        if (curRow && ctx.affCfg.enabled && !curRow.affinity_locked) {
          const dec = computeInactivityDecay({
            affinity: curRow.affinity,
            intimacy: curRow.intimacy,
            lastInteractionAt: Number(curRow.last_seen_at) || 0,
            nowMs: now,
            locked: false,
            config: ctx.affCfg,
          });
          if (dec.decayed) {
            db.prepare(`UPDATE member_profiles SET affinity = ?, intimacy = ? WHERE group_id = ? AND user_id = ?`)
              .run(dec.afterAffinity, dec.afterIntimacy, curRow.group_id, curRow.user_id);
            curRow.affinity = dec.afterAffinity;
            curRow.intimacy = dec.afterIntimacy;
            if (mergedUser) syncUserAffectionRows(uid, curRow, profileGid);
            const stDec = resolveAffectionStage(dec.afterAffinity);
            insertAffectionLog({
              scope: sc,
              groupId: profileGid,
              userId: uid,
              nickname: cleanName || uid,
              source: 'decay',
              rawDelta: dec.affinityDelta,
              appliedDelta: dec.affinityDelta,
              beforeScore: roundAffectionScore((dec.afterAffinity || 0) - (dec.affinityDelta || 0)),
              afterScore: dec.afterAffinity,
              stageKey: stDec.key,
              stageLabel: stDec.label,
              damped: false,
              damperNote: `久未互动回落(${dec.inactiveDays}天)`,
              reason: `超过 ${ctx.affCfg.decayGraceDays} 天未互动温和衰减`,
              nowMs: now,
            });
          }
        }

        const botSpokeRecently = !directToBot && Boolean(
          db.prepare(`SELECT 1 FROM raw_events WHERE scope = ? AND is_self = 1 AND created_at >= ? LIMIT 1`).get(sc, now - 3 * 60 * 1000)
        );
        const engagedWithBot = directToBot || botSpokeRecently;
        const interDelta = engagedWithBot ? 1 : 0;
        const affDelta = directToBot ? 2.5 : (botSpokeRecently ? 1.5 : 0.25);
        const lurkWarmCap = Math.min(8, ctx.affCfg.passiveWarmupCap);
        const warmCap = ctx.affCfg.enabled ? (engagedWithBot ? ctx.affCfg.passiveWarmupCap : lurkWarmCap) : 0;
        stmtUpsertActivity.run(profileGid, uid, cleanName, interDelta, warmCap, affDelta, now, now, warmCap, warmCap, warmCap);

        // 2. 跨天连续陪伴天数 + 亲密度被动滋养（仅真实与我互动才算连续陪伴并突破路人封顶 8 分）
        const updatedCur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid);
        if (updatedCur) {
          const todayDate = getAffectionBeijingDate(now);
          const prevDate = String(curRow?.last_interaction_date || updatedCur.last_interaction_date || '');
          const yesterdayDate = getAffectionBeijingDate(now - 24 * 3600_000);
          const isNewDay = Boolean(todayDate && prevDate !== todayDate);
          let nextStreak = Math.max(engagedWithBot ? 1 : 0, Number(curRow?.streak_days ?? updatedCur.streak_days) || 0);
          if (engagedWithBot && isNewDay) {
            nextStreak = prevDate === yesterdayDate ? nextStreak + 1 : 1;
          }
          const isLockedNow = Boolean(curRow ? curRow.affinity_locked : updatedCur.affinity_locked);
          const streakBonus = ctx.affCfg.enabled && !isLockedNow && engagedWithBot
            ? computeStreakBonus({ streakDays: nextStreak, isNewDay })
            : 0;
          const meaningfulMsg = !TRIVIAL_NOISE_RE.test(cleanText) && cleanText.length >= 6;
          let nextIntimacy = roundDimensionScore(curRow?.intimacy ?? updatedCur.intimacy ?? 0);
          if (ctx.affCfg.enabled && !isLockedNow) {
            const intStep = directToBot ? 0.5 : (botSpokeRecently ? 0.3 : 0.08);
            const intGain = streakBonus + (meaningfulMsg && nextIntimacy < warmCap ? intStep : 0);
            if (intGain > 0) {
              const intCap = Math.max(nextIntimacy, warmCap + (streakBonus > 0 ? 15 : 0));
              nextIntimacy = roundDimensionScore(Math.min(100, Math.min(intCap, nextIntimacy + intGain)));
            }
          }
          const curAffBase = curRow ? roundAffectionScore(curRow.affinity) : 0;
          const finalAff = mergedUser && curRow && !isLockedNow
            ? (curAffBase < 0
                ? curAffBase
                : roundAffectionScore(Math.min(Math.max(curAffBase, warmCap), curAffBase + (curAffBase < warmCap ? affDelta : 0))))
            : roundAffectionScore(updatedCur.affinity);
          const effectiveAff = mergedUser && curRow
            ? (isLockedNow ? curAffBase : (curAffBase < 0 ? curAffBase : Math.max(roundAffectionScore(updatedCur.affinity), finalAff)))
            : roundAffectionScore(updatedCur.affinity);
          let nextTrust = roundDimensionScore(curRow ? curRow.trust : updatedCur.trust);
          if (ctx.affCfg.enabled && !isLockedNow && curAffBase >= 0 && warmCap > 0 && engagedWithBot) {
            const trustWarmCap = Math.max(0, Math.round(warmCap * 0.65));
            const trustStreakGain = (isNewDay && nextStreak >= 2) ? (nextStreak >= 7 ? 0.6 : 0.3) : 0;
            const trustDirectGain = (meaningfulMsg && engagedWithBot && nextTrust < trustWarmCap) ? 0.15 : 0;
            const totalTrustGain = trustStreakGain + trustDirectGain;
            if (totalTrustGain > 0) {
              const trustCap = Math.max(nextTrust, trustWarmCap + (trustStreakGain > 0 ? 8 : 0));
              nextTrust = roundDimensionScore(Math.min(100, Math.min(trustCap, nextTrust + totalTrustGain)));
            }
          }
          const nextNote = curRow ? String(curRow.affinity_note || '') : String(updatedCur.affinity_note || '');
          const nextUpdatedAt = Math.max(Number(curRow?.affinity_updated_at) || 0, Number(updatedCur.affinity_updated_at) || 0);
          const nextImpJson = curRow?.emotion_imprint_json && curRow.emotion_imprint_json !== '{}'
            ? curRow.emotion_imprint_json
            : (updatedCur.emotion_imprint_json || '{}');
          const nextMsJson = curRow?.milestones_json && curRow.milestones_json !== '[]'
            ? curRow.milestones_json
            : (updatedCur.milestones_json || '[]');

          db.prepare(`
            UPDATE member_profiles
            SET affinity = ?, trust = ?, intimacy = ?, affinity_locked = ?, affinity_note = ?,
                affinity_updated_at = ?, streak_days = ?, last_interaction_date = ?,
                emotion_imprint_json = ?, milestones_json = ?
            WHERE group_id = ? AND user_id = ?
          `).run(
            effectiveAff,
            nextTrust,
            nextIntimacy,
            isLockedNow ? 1 : 0,
            nextNote,
            nextUpdatedAt,
            nextStreak,
            todayDate,
            nextImpJson,
            nextMsJson,
            profileGid,
            uid,
          );

          if (mergedUser) {
            const freshRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profileGid, uid);
            if (freshRow) syncUserAffectionRows(uid, freshRow, profileGid);
          }
        }
      }
    } catch (err) {
      log(`[memory-sqlite] 写入 L0 事件失败: ${err?.message ?? err}`);
    }
  }

  return {
    formatHistoryRow,
    searchHistory,
    getHistoryContext,
    listHistoryPage,
    recordEvent,
  };
}
