/**
 * L2 群友立体画像、群记忆、人际关系与同场互动抽样整理 (src/sqlite/profiles.js)
 */
import {
  resolveActiveEmotionImprint,
  resolveCompositeRelationshipProfile,
  resolveAffectionStage,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  STOP_TAGS,
  AUTO_RULE_RELATIONS,
  filterEventsWithAntiFeedbackFirewall,
  isCleanTagToken,
  extractInterestTagsFromTexts,
  extractNicknameRoots,
  extractMemberAliasesFromContext,
  extractMemberFactsFromTexts,
  computeMemberBehaviorStats,
  summarizeActiveTimeSlot,
  sanitizeDisplayName,
  normalizeProfileGroupId,
  safeParseJsonArray,
} from './utils.js';

export function createProfilesModule(ctx) {
  const { db, log } = ctx;
  const writeAudit = (...args) => ctx.api.writeAudit(...args);
  const isWechatGroupId = (...args) => ctx.api.isWechatGroupId(...args);
  const isPrivateProfileGroupId = (...args) => ctx.api.isPrivateProfileGroupId(...args);
  const formatProfileScope = (...args) => ctx.api.formatProfileScope(...args);
  const findIdentityLink = (...args) => ctx.api.findIdentityLink(...args);
  const getIdentityCluster = (...args) => ctx.api.getIdentityCluster(...args);
  const buildClusterWhereSql = (...args) => ctx.api.buildClusterWhereSql(...args);
  const isMergedOwner = (...args) => ctx.api.isMergedOwner(...args);
  const isMergedUser = (...args) => ctx.api.isMergedUser(...args);
  const expandQqCompatibleScopes = (...args) => ctx.api.expandQqCompatibleScopes(...args);
  const addFact = (...args) => ctx.api.addFact(...args);
  const listAffectionLogs = (...args) => ctx.api.listAffectionLogs(...args);
  const enqueueDlq = (...args) => ctx.api.enqueueDlq(...args);
  const rebuildWikiPages = (...args) => ctx.api.rebuildWikiPages(...args);

  function upsertProfile({
    groupId = '',
    userId = '',
    nickname = undefined,
    nicknameLocked = undefined,
    summary = undefined,
    tags = null,
    aliases = null,
    relation = undefined,
    dmNickname = undefined,
    dmRelation = undefined,
    dmSummary = undefined,
    jokes = null,
    affinity = undefined,
    affinityLocked = undefined,
    affinityNote = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return false;
    const gid = normalizeProfileGroupId(groupId);
    const cleanName = sanitizeDisplayName(nickname, 40);
    const rawUid = String(userId || '').trim();
    let uid = rawUid.startsWith('name:')
      ? rawUid
      : (/^\d+$/.test(rawUid) ? rawUid : '');
    if (!gid) return false;
    if (!uid && cleanName) {
      const byName = db.prepare(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(gid, cleanName);
      uid = byName?.user_id || `name:${cleanName}`;
    }
    if (!uid && rawUid) {
      const fallbackNick = sanitizeDisplayName(rawUid, 40);
      if (fallbackNick) {
        const byRaw = db.prepare(`SELECT user_id FROM member_profiles WHERE group_id = ? AND nickname = ? LIMIT 1`).get(gid, fallbackNick);
        uid = byRaw?.user_id || `name:${fallbackNick}`;
      }
    }
    if (!uid) return false;
    const cleanSum = String(summary ?? '').trim().slice(0, 240);
    const tagsJson = JSON.stringify(
      Array.isArray(tags) ? tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 8) : [],
    );
    const aliasesJson = JSON.stringify(
      Array.isArray(aliases) ? aliases.map((t) => sanitizeDisplayName(t, 30)).filter(Boolean).slice(0, 8) : [],
    );
    const jokesJson = JSON.stringify(
      Array.isArray(jokes) ? jokes.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 12) : [],
    );
    const cleanRel = relation !== undefined ? String(relation || '').trim().slice(0, 60) : null;
    const cleanDmNick = dmNickname !== undefined ? sanitizeDisplayName(dmNickname, 40) : null;
    const cleanDmRel = dmRelation !== undefined ? String(dmRelation || '').trim().slice(0, 60) : null;
    const cleanDmSum = dmSummary !== undefined ? String(dmSummary || '').trim().slice(0, 240) : null;
    const AUTO_RULE_SUM_RE = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)(?:（群内常称[^）]*）)?（累计 \d+ 条发言/;
    const resolveEditedSource = (provided, nextVal, prevVal, prevSrc, autoRe = null) => {
      if (!provided) return String(prevSrc || '');
      if (!nextVal) return '';
      if (nextVal === String(prevVal || '').trim()) return String(prevSrc || '');
      if (autoRe && autoRe.test(nextVal)) return 'rule';
      return 'manual';
    };

    const cur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    if (!cur) {
      const initAff = affinity !== undefined ? roundAffectionScore(affinity) : 0;
      const initLock = affinityLocked ? 1 : 0;
      const initNickLock = (typeof nicknameLocked === 'boolean')
        ? (nicknameLocked ? 1 : 0)
        : (cleanName ? 1 : 0);
      const initNote = affinityNote !== undefined ? String(affinityNote || '').trim().slice(0, 120) : '';
      const initSumSrc = resolveEditedSource(summary !== undefined, cleanSum, '', '', AUTO_RULE_SUM_RE);
      const initRelSrc = resolveEditedSource(cleanRel !== null, cleanRel || '', '', '');
      const initDmRelSrc = resolveEditedSource(cleanDmRel !== null, cleanDmRel || '', '', '');
      const initDmSumSrc = resolveEditedSource(cleanDmSum !== null, cleanDmSum || '', '', '', AUTO_RULE_SUM_RE);
      db.prepare(`
        INSERT INTO member_profiles(
          group_id, user_id, nickname, nickname_locked, summary, summary_source, tags_json,
          aliases_json, relation, relation_source, dm_nickname, dm_relation, dm_relation_source, dm_summary, dm_summary_source, jokes_json,
          msg_count, interaction_count, affinity, affinity_locked, affinity_note, affinity_updated_at,
          last_seen_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, ?, ?, ?)
      `).run(
        gid, uid, cleanName, initNickLock, cleanSum, initSumSrc, tagsJson,
        aliasesJson, cleanRel || '', initRelSrc, cleanDmNick || '', cleanDmRel || '', initDmRelSrc, cleanDmSum || '', initDmSumSrc, jokesJson,
        initAff, initLock, initNote, affinity !== undefined ? nowMs : 0,
        nowMs, nowMs,
      );
    } else {
      const hasNickField = nickname !== undefined;
      const nextNick = hasNickField ? cleanName : (cur.nickname || '');
      const nextNickLock = (typeof nicknameLocked === 'boolean')
        ? (nicknameLocked ? 1 : 0)
        : (hasNickField
          ? (cleanName ? (cleanName !== (cur.nickname || '') ? 1 : Number(cur.nickname_locked || 0)) : 0)
          : Number(cur.nickname_locked || 0));
      const nextSum = summary !== undefined ? cleanSum : cur.summary;
      const nextSumSrc = resolveEditedSource(summary !== undefined, nextSum, cur.summary, cur.summary_source, AUTO_RULE_SUM_RE);
      const nextTags = tags !== null ? tagsJson : cur.tags_json;
      const nextAliases = aliases !== null ? aliasesJson : (cur.aliases_json || '[]');
      const nextJokes = jokes !== null ? jokesJson : (cur.jokes_json || '[]');
      const nextRel = cleanRel !== null ? cleanRel : (cur.relation || '');
      const nextRelSrc = resolveEditedSource(cleanRel !== null, nextRel, cur.relation, cur.relation_source);
      const nextDmNick = cleanDmNick !== null ? cleanDmNick : (cur.dm_nickname || '');
      const nextDmRel = cleanDmRel !== null ? cleanDmRel : (cur.dm_relation || '');
      const nextDmRelSrc = resolveEditedSource(cleanDmRel !== null, nextDmRel, cur.dm_relation, cur.dm_relation_source);
      const nextDmSum = cleanDmSum !== null ? cleanDmSum : (cur.dm_summary || '');
      const nextDmSumSrc = resolveEditedSource(cleanDmSum !== null, nextDmSum, cur.dm_summary, cur.dm_summary_source, AUTO_RULE_SUM_RE);
      const nextAff = affinity !== undefined ? roundAffectionScore(affinity) : roundAffectionScore(cur.affinity);
      const nextLock = affinityLocked !== undefined ? (affinityLocked ? 1 : 0) : Number(cur.affinity_locked || 0);
      const nextNote = affinityNote !== undefined ? String(affinityNote || '').trim().slice(0, 120) : (cur.affinity_note || '');
      const nextAffTs = (affinity !== undefined || affinityLocked !== undefined) ? nowMs : (Number(cur.affinity_updated_at) || 0);
      db.prepare(`
        UPDATE member_profiles SET
          nickname = ?,
          nickname_locked = ?,
          summary = ?,
          summary_source = ?,
          tags_json = ?,
          aliases_json = ?,
          relation = ?,
          relation_source = ?,
          dm_nickname = ?,
          dm_relation = ?,
          dm_relation_source = ?,
          dm_summary = ?,
          dm_summary_source = ?,
          jokes_json = ?,
          affinity = ?,
          affinity_locked = ?,
          affinity_note = ?,
          affinity_updated_at = ?,
          updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        nextNick, nextNickLock, nextSum, nextSumSrc, nextTags,
        nextAliases, nextRel, nextRelSrc, nextDmNick, nextDmRel, nextDmRelSrc, nextDmSum, nextDmSumSrc, nextJokes,
        nextAff, nextLock, nextNote, nextAffTs,
        nowMs, gid, uid,
      );
    }
    // 私聊专属字段（dm_*）同步维护到对应平台的 private 权威行（QQ -> private，微信 -> wechat:private），防止跨平台串线
    const privGid = isWechatGroupId(gid) ? 'wechat:private' : 'private';
    if (gid !== privGid && (cleanDmNick !== null || cleanDmRel !== null || cleanDmSum !== null)) {
      const privCur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(privGid, uid);
      if (!privCur) {
        if (cleanDmNick || cleanDmRel || cleanDmSum) {
          const pDmRelSrc = resolveEditedSource(cleanDmRel !== null, cleanDmRel || '', '', '');
          const pDmSumSrc = resolveEditedSource(cleanDmSum !== null, cleanDmSum || '', '', '', AUTO_RULE_SUM_RE);
          db.prepare(`
            INSERT INTO member_profiles(
              group_id, user_id, nickname, summary, tags_json,
              aliases_json, relation, dm_nickname, dm_relation, dm_relation_source, dm_summary, dm_summary_source, jokes_json,
              msg_count, interaction_count, affinity, affinity_locked, affinity_note, affinity_updated_at,
              last_seen_at, updated_at
            )
            VALUES (?, ?, ?, '', '[]', '[]', '', ?, ?, ?, ?, ?, '[]', 0, 0, 0, 0, '', 0, ?, ?)
          `).run(privGid, uid, cleanName, cleanDmNick || '', cleanDmRel || '', pDmRelSrc, cleanDmSum || '', pDmSumSrc, nowMs, nowMs);
        }
      } else {
        const nextPrivDmRel = cleanDmRel !== null ? cleanDmRel : (privCur.dm_relation || '');
        const nextPrivDmRelSrc = resolveEditedSource(cleanDmRel !== null, nextPrivDmRel, privCur.dm_relation, privCur.dm_relation_source);
        const nextPrivDmSum = cleanDmSum !== null ? cleanDmSum : (privCur.dm_summary || '');
        const nextPrivDmSumSrc = resolveEditedSource(cleanDmSum !== null, nextPrivDmSum, privCur.dm_summary, privCur.dm_summary_source, AUTO_RULE_SUM_RE);
        db.prepare(`
          UPDATE member_profiles SET
            dm_nickname = ?,
            dm_relation = ?,
            dm_relation_source = ?,
            dm_summary = ?,
            dm_summary_source = ?,
            updated_at = ?
          WHERE group_id = ? AND user_id = ?
        `).run(
          cleanDmNick !== null ? cleanDmNick : (privCur.dm_nickname || ''),
          nextPrivDmRel,
          nextPrivDmRelSrc,
          nextPrivDmSum,
          nextPrivDmSumSrc,
          nowMs,
          privGid,
          uid,
        );
      }
    }
    writeAudit('update', 'profile', formatProfileScope(gid, uid), uid, `更新画像 ${cleanName || uid}`, nowMs);
    return true;
  }

  function deleteProfile({ groupId = '', userId = '' } = {}) {
    if (ctx.closed) return false;
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const digitUid = rawUid.replace(/\D/g, '');
    const uid = rawUid.startsWith('name:') ? rawUid : (digitUid || rawUid);
    if (!gid || !uid) return false;
    const res = db.prepare(`DELETE FROM member_profiles WHERE group_id = ? AND user_id = ?`).run(gid, uid);
    return Number(res.changes) > 0;
  }

  function listMemberEvents({ groupId = '', userId = '', limit = 30 } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    const clauses = [];
    const params = [];
    if (gid === 'wechat:private') {
      clauses.push("(group_id = 'wechat:private' OR LOWER(scope) LIKE 'wechat:private:%')");
    } else if (gid === 'private') {
      clauses.push("(group_id = 'private' OR LOWER(scope) LIKE 'private:%' OR LOWER(scope) LIKE 'qq:private:%')");
    } else if (gid) {
      clauses.push('group_id = ?');
      params.push(gid);
    }
    if (uid) {
      clauses.push('user_id = ?');
      params.push(uid);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      ${whereSql}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `).all(...params, lim);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope,
      groupId: r.group_id,
      userId: r.user_id,
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: r.text,
      isSelf: Boolean(r.is_self),
      createdAt: r.created_at,
    }));
  }

  /**
   * 专供 Sleep 夜间画像整理挑选尚未生成深度画像（空画像或规则占位模板）的活跃成员，
   * 独立按 msg_count DESC 排序，避免与控制台 listProfiles（有画像优先）冲突造成死锁。
   */
  function listUnconsolidatedProfiles({ minMsgCount = 3, limit = 10 } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(50, Math.max(1, Number(limit) || 10));
    const minMsg = Math.max(1, Number(minMsgCount) || 3);
    const autoSummaryRe = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)/;
    const rows = db.prepare(`
      SELECT group_id, user_id, nickname, summary, summary_source, msg_count, interaction_count, affinity, last_seen_at
      FROM member_profiles
      WHERE msg_count >= ?
        AND (
          TRIM(COALESCE(summary, '')) = ''
          OR summary_source = 'rule'
        )
      ORDER BY msg_count DESC, last_seen_at DESC
      LIMIT ?
    `).all(minMsg, lim * 3);
    return rows
      .filter((r) => !String(r.summary || '').trim() || r.summary_source === 'rule' || autoSummaryRe.test(String(r.summary || '').trim()))
      .slice(0, lim)
      .map((r) => ({
        groupId: r.group_id,
        userId: r.user_id,
        nickname: sanitizeDisplayName(r.nickname, 40),
        summary: r.summary || '',
        msgCount: r.msg_count,
        interactionCount: r.interaction_count,
        affinity: roundAffectionScore(r.affinity),
        lastSeenAt: r.last_seen_at,
      }));
  }

  function listProfiles({ groupId = '', limit = 40 } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(300, Math.max(1, Number(limit) || 40));
    const gid = normalizeProfileGroupId(groupId);
    const rows = gid
      ? db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? ORDER BY (CASE WHEN TRIM(COALESCE(summary, '')) <> '' OR TRIM(COALESCE(dm_summary, '')) <> '' THEN 0 ELSE 1 END), affinity DESC, msg_count DESC, last_seen_at DESC LIMIT ?`).all(gid, lim)
      : db.prepare(`SELECT * FROM member_profiles ORDER BY (CASE WHEN TRIM(COALESCE(summary, '')) <> '' OR TRIM(COALESCE(dm_summary, '')) <> '' THEN 0 ELSE 1 END), affinity DESC, msg_count DESC, last_seen_at DESC LIMIT ?`).all(lim);
    return rows.map((r) => {
      const wcFlag = isWechatGroupId(r.group_id) ? 1 : 0;
      const dmScope = wcFlag ? `wechat:private:${r.user_id}` : `private:${r.user_id}`;
      const dmFactsRow = db.prepare(`
        SELECT COUNT(*) AS c FROM memory_facts
        WHERE archived = 0 AND visibility = 'dm' AND (owner_uid = ? OR scope = ?)
          AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%'))
      `).get(r.user_id, dmScope, wcFlag, wcFlag);
      const factCntRow = db.prepare(`
        SELECT COUNT(*) AS c FROM memory_facts
        WHERE archived = 0 AND (owner_uid = ? OR scope = ?)
          AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%'))
      `).get(r.user_id, dmScope, wcFlag, wcFlag);
      return {
        groupId: r.group_id,
        userId: r.user_id,
        nickname: sanitizeDisplayName(r.nickname, 40),
        summary: r.summary,
        summarySource: r.summary_source || '',
        tags: safeParseJsonArray(r.tags_json, 8),
        aliases: safeParseJsonArray(r.aliases_json, 8),
        relation: r.relation || '',
        relationSource: r.relation_source || '',
        dmNickname: sanitizeDisplayName(r.dm_nickname, 40),
        dmRelation: r.dm_relation || '',
        dmRelationSource: r.dm_relation_source || '',
        dmSummary: r.dm_summary || '',
        dmSummarySource: r.dm_summary_source || '',
        jokes: safeParseJsonArray(r.jokes_json, 12),
        hasDm: Boolean(r.dm_summary || r.dm_nickname || r.dm_relation || (Number(dmFactsRow?.c) || 0) > 0),
        factCount: Number(factCntRow?.c) || 0,
        msgCount: r.msg_count,
        interactionCount: r.interaction_count,
        affinity: roundAffectionScore(r.affinity),
        trust: roundDimensionScore(r.trust),
        intimacy: roundDimensionScore(r.intimacy),
        affinityLocked: Boolean(r.affinity_locked),
        affinityNote: r.affinity_note || '',
        affinityUpdatedAt: Number(r.affinity_updated_at) || 0,
        affinityStage: resolveAffectionStage(r.affinity),
        compositeProfile: resolveCompositeRelationshipProfile({
          affinity: r.affinity,
          trust: r.trust,
          intimacy: r.intimacy,
        }),
        streakDays: Number(r.streak_days) || 0,
        activeImprint: resolveActiveEmotionImprint(r.emotion_imprint_json),
        milestones: safeParseJsonArray(r.milestones_json, 12),
        isOwnerMerged: isMergedOwner(r.user_id, Boolean(wcFlag)),
        isAffectionMerged: isMergedUser(r.user_id, Boolean(wcFlag)),
        linkedIdentity: (() => {
          const lnk = findIdentityLink(r.user_id, Boolean(wcFlag));
          return lnk ? { qq: lnk.qq, wechat: lnk.wechat, label: lnk.label || '', isOwner: Boolean(lnk.isOwner) } : null;
        })(),
        lastSeenAt: r.last_seen_at,
        updatedAt: r.updated_at,
      };
    });
  }

  function resolveTargetMember({ groupId = '', userId = '', nickname = '' } = {}) {
    let gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const cleanNick = sanitizeDisplayName(nickname, 40);
    let uid = rawUid.startsWith('name:')
      ? rawUid
      : (/^\d+$/.test(rawUid) ? rawUid : '');

    if (!gid && uid) {
      const foundProf = db.prepare(`
        SELECT group_id FROM member_profiles WHERE user_id = ? ORDER BY updated_at DESC LIMIT 1
      `).get(uid);
      gid = foundProf?.group_id || 'private';
    }
    if (!gid) return null;

    if (!uid && cleanNick) {
      // 1. 先按群内画像昵称（仅私聊允许匹配 dm_nickname）及 JS 精确解析 aliases_json 匹配，禁用未转义 SQL LIKE 通配符
      const profCandidates = db.prepare(`
        SELECT user_id, nickname, dm_nickname, aliases_json FROM member_profiles
        WHERE group_id = ?
        ORDER BY updated_at DESC
      `).all(gid);
      const exactMatches = profCandidates.filter((row) => {
        if (row.nickname === cleanNick) return true;
        if (isPrivateProfileGroupId(gid) && row.dm_nickname === cleanNick) return true;
        const aliasesArr = safeParseJsonArray(row.aliases_json, 12);
        return aliasesArr.includes(cleanNick);
      });
      const distinctUids = [...new Set(exactMatches.map((r) => r.user_id).filter(Boolean))];
      if (distinctUids.length === 1) {
        uid = distinctUids[0];
      } else if (distinctUids.length === 0) {
        // 2. 再从 L0 最近发言记录反查真实数字 QQ 号，兼容隐藏 QQ 号隐私模式下的昵称定位
        const byEvent = db.prepare(`
          SELECT user_id FROM raw_events
          WHERE group_id = ? AND nickname = ? AND is_self = 0 AND user_id <> ''
          ORDER BY id DESC LIMIT 1
        `).get(gid, cleanNick);
        uid = byEvent?.user_id || `name:${cleanNick}`;
      } else {
        // 同群存在多个同名/同别名不同 QQ 号成员：精确优先匹配 nickname 本名唯一者，否则拒绝盲改他人
        const nickOnly = [...new Set(exactMatches.filter((r) => r.nickname === cleanNick).map((r) => r.user_id))];
        if (nickOnly.length === 1) uid = nickOnly[0];
        else return null;
      }
    }
    if (!uid) return null;
    const cur = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    return {
      gid,
      uid,
      nickname: cleanNick || sanitizeDisplayName(cur?.nickname || '', 40) || uid,
      cur,
    };
  }

  function upsertRelation({
    scope = '',
    ownerUid = '',
    targetUid = '',
    targetName = '',
    relation = '',
    note = '',
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return { ok: false };
    const cleanOwner = String(ownerUid || '').trim().slice(0, 48);
    const cleanRel = String(relation || '').trim().slice(0, 40);
    const cleanTargetName = String(targetName || '').trim().slice(0, 40);
    const cleanTargetUid = String(targetUid || '').trim().slice(0, 48);
    if (!cleanOwner || !cleanRel || (!cleanTargetName && !cleanTargetUid)) return { ok: false };
    const sc = String(scope || '').trim().slice(0, 64);
    const cleanNote = String(note || '').trim().slice(0, 160);
    const existing = cleanTargetUid
      ? db.prepare(`SELECT id FROM member_relations WHERE scope = ? AND owner_uid = ? AND target_uid = ? LIMIT 1`).get(sc, cleanOwner, cleanTargetUid)
      : db.prepare(`SELECT id FROM member_relations WHERE scope = ? AND owner_uid = ? AND target_uid = '' AND target_name = ? LIMIT 1`).get(sc, cleanOwner, cleanTargetName);
    if (existing?.id) {
      db.prepare(`
        UPDATE member_relations
        SET target_name = CASE WHEN ? <> '' THEN ? ELSE target_name END,
            relation = ?,
            note = CASE WHEN ? <> '' THEN ? ELSE note END,
            updated_at = ?
        WHERE id = ?
      `).run(cleanTargetName, cleanTargetName, cleanRel, cleanNote, cleanNote, nowMs, existing.id);
      writeAudit('update', 'relation', sc, cleanOwner, `${cleanRel} -> ${cleanTargetName || cleanTargetUid}`, nowMs);
      return { ok: true, id: Number(existing.id), updated: true };
    }
    const res = db.prepare(`
      INSERT INTO member_relations(scope, owner_uid, target_uid, target_name, relation, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(sc, cleanOwner, cleanTargetUid, cleanTargetName, cleanRel, cleanNote, nowMs, nowMs);
    writeAudit('add', 'relation', sc, cleanOwner, `${cleanRel} -> ${cleanTargetName || cleanTargetUid}`, nowMs);
    return { ok: true, id: Number(res.lastInsertRowid) };
  }

  function deleteRelation(id) {
    if (ctx.closed) return false;
    const numId = Number(id);
    if (!Number.isSafeInteger(numId) || numId <= 0) return false;
    const res = db.prepare(`DELETE FROM member_relations WHERE id = ?`).run(numId);
    if (res.changes > 0) writeAudit('delete', 'relation', '', String(numId), '移除人物关系边');
    return res.changes > 0;
  }

  function getGroupMemory(scope = 'global') {
    if (ctx.closed) return { scope, summary: '', updatedAt: 0 };
    const sc = String(scope || 'global').trim() || 'global';
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');
    const row = db.prepare(`
      SELECT scope, summary, updated_at FROM group_memories
      WHERE scope IN (${scopePlaceholders})
      ORDER BY (CASE WHEN summary <> '' THEN 0 ELSE 1 END), updated_at DESC
      LIMIT 1
    `).get(...compatScopes);
    return row ? { scope: sc, summary: row.summary || '', updatedAt: row.updated_at || 0 } : { scope: sc, summary: '', updatedAt: 0 };
  }

  function saveGroupMemory({ scope = 'global', summary = '', nowMs = Date.now() } = {}) {
    if (ctx.closed) return false;
    const sc = String(scope || 'global').trim() || 'global';
    const clean = String(summary || '').trim().slice(0, 400);
    db.prepare(`
      INSERT INTO group_memories(scope, summary, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(scope) DO UPDATE SET summary = excluded.summary, updated_at = excluded.updated_at
    `).run(sc, clean, nowMs);
    writeAudit('update', 'group', sc, sc, `更新群画像摘要（${clean.length} 字）`, nowMs);
    return true;
  }

  function getGroupDetail(scope = 'global') {
    if (ctx.closed) return { ok: false };
    const sc = String(scope || 'global').trim() || 'global';
    const compatScopes = expandQqCompatibleScopes(sc);
    const scopePlaceholders = compatScopes.map(() => '?').join(', ');
    const meta = getGroupMemory(sc);
    const facts = db.prepare(`
      SELECT * FROM memory_facts WHERE scope IN (${scopePlaceholders}) AND archived = 0 AND COALESCE(visibility, 'public') <> 'dm'
      ORDER BY importance DESC, updated_at DESC LIMIT 120
    `).all(...compatScopes);
    const archivedFacts = db.prepare(`
      SELECT * FROM memory_facts WHERE scope IN (${scopePlaceholders}) AND archived = 1
      ORDER BY updated_at DESC LIMIT 80
    `).all(...compatScopes);
    return {
      ok: true,
      scope: sc,
      summary: meta.summary,
      updatedAt: meta.updatedAt,
      facts,
      archivedFacts,
    };
  }

  function getMemberDetail({ groupId = '', userId = '' } = {}) {
    if (ctx.closed) return { ok: false };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false };
    const isWc = isWechatGroupId(gid);
    const wcFlag = isWc ? 1 : 0;
    const isPriv = isPrivateProfileGroupId(gid);
    const privGid = isWc ? 'wechat:private' : 'private';
    const scopeKey = formatProfileScope(gid, uid);
    const { members: clusterMembers, link: idLink } = getIdentityCluster(uid, isWc);
    const linkedIdentity = idLink
      ? {
          id: idLink.id,
          label: idLink.label || '',
          isOwner: Boolean(idLink.isOwner),
          qq: idLink.qq,
          wechat: idLink.wechat,
          peerUid: isWc ? idLink.qq : idLink.wechat,
          peerPlatform: isWc ? 'qq' : 'wechat',
        }
      : null;
    const profRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
    const privRow = !isPriv
      ? db.prepare(`SELECT dm_nickname, dm_relation, dm_summary FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(privGid, uid)
      : null;
    const profile = profRow
      ? {
          groupId: profRow.group_id,
          userId: profRow.user_id,
          nickname: sanitizeDisplayName(profRow.nickname, 40),
          summary: profRow.summary,
          tags: safeParseJsonArray(profRow.tags_json, 8),
          aliases: safeParseJsonArray(profRow.aliases_json, 8),
          relation: profRow.relation || '',
          dmNickname: sanitizeDisplayName(privRow?.dm_nickname || profRow.dm_nickname, 40),
          dmRelation: privRow?.dm_relation || profRow.dm_relation || '',
          dmSummary: privRow?.dm_summary || profRow.dm_summary || '',
          jokes: safeParseJsonArray(profRow.jokes_json, 12),
          msgCount: profRow.msg_count,
          interactionCount: profRow.interaction_count,
          affinity: roundAffectionScore(profRow.affinity),
          trust: roundDimensionScore(profRow.trust),
          intimacy: roundDimensionScore(profRow.intimacy),
          affinityLocked: Boolean(profRow.affinity_locked),
          affinityNote: profRow.affinity_note || '',
          affinityUpdatedAt: Number(profRow.affinity_updated_at) || 0,
          affinityStage: resolveAffectionStage(profRow.affinity),
          compositeProfile: resolveCompositeRelationshipProfile({
            affinity: profRow.affinity,
            trust: profRow.trust,
            intimacy: profRow.intimacy,
          }),
          streakDays: Number(profRow.streak_days) || 0,
          activeImprint: resolveActiveEmotionImprint(profRow.emotion_imprint_json),
          milestones: safeParseJsonArray(profRow.milestones_json, 12),
          isOwnerMerged: isMergedOwner(profRow.user_id, isWc),
          isAffectionMerged: isMergedUser(profRow.user_id, isWc),
          linkedIdentity,
          lastSeenAt: profRow.last_seen_at,
          updatedAt: profRow.updated_at,
        }
      : null;

    const dmScope = isWc ? `wechat:private:${uid}` : `private:${uid}`;
    const dmScopes = [...new Set([
      ...(isWc ? [dmScope] : [dmScope, `qq:private:${uid}`]),
      ...(linkedIdentity
        ? (isWc ? [`private:${linkedIdentity.peerUid}`, `qq:private:${linkedIdentity.peerUid}`] : [`wechat:private:${linkedIdentity.peerUid}`])
        : []),
      ...(linkedIdentity?.isOwner ? ['desktop:pet'] : []),
    ])];
    const dmPlaceholders = dmScopes.map(() => '?').join(', ');
    const factOwnerWhere = buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope');

    const publicFacts = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 0 AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet'
        AND ${factOwnerWhere.sql}
      ORDER BY CASE WHEN scope = ? THEN 0 ELSE 1 END, importance DESC, updated_at DESC
      LIMIT 80
    `).all(...factOwnerWhere.args, scopeKey);

    const dmFacts = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 0
        AND (
          scope IN (${dmPlaceholders})
          OR (visibility = 'dm' AND ${factOwnerWhere.sql})
        )
      ORDER BY importance DESC, updated_at DESC
      LIMIT 80
    `).all(...dmScopes, ...factOwnerWhere.args);

    const archivedFacts = db.prepare(`
      SELECT * FROM memory_facts
      WHERE archived = 1
        AND (${factOwnerWhere.sql} OR (scope IN (${dmPlaceholders}) AND COALESCE(owner_uid, '') = ''))
      ORDER BY updated_at DESC LIMIT 60
    `).all(...factOwnerWhere.args, ...dmScopes);

    const relOwnerWhere = buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope');
    const relations = isPriv
      ? db.prepare(`
          SELECT * FROM member_relations
          WHERE ${relOwnerWhere.sql}
          ORDER BY updated_at DESC, id DESC LIMIT 40
        `).all(...relOwnerWhere.args)
      : db.prepare(`
          SELECT * FROM member_relations
          WHERE owner_uid = ? AND (scope = ? OR scope = 'global' OR scope = '')
          ORDER BY updated_at DESC, id DESC LIMIT 40
        `).all(uid, scopeKey);

    const recalls = db.prepare(`
      SELECT * FROM memory_recalls WHERE speaker_id = ? OR scope IN (${dmPlaceholders})
      ORDER BY created_at DESC, id DESC LIMIT 30
    `).all(uid, ...dmScopes);

    const audits = db.prepare(`
      SELECT * FROM memory_audits
      WHERE target_id = ?
         OR target_id = ?
         OR scope = ?
         OR (target_type = 'fact' AND target_id IN (
               SELECT CAST(id AS TEXT) FROM memory_facts WHERE owner_uid = ? OR scope = ?
             ))
         OR (target_type = 'relation' AND target_id IN (
               SELECT CAST(id AS TEXT) FROM member_relations WHERE owner_uid = ?
             ))
      ORDER BY created_at DESC, id DESC LIMIT 40
    `).all(uid, `${gid}:${uid}`, dmScope, uid, dmScope, uid);

    const events = listMemberEvents({ groupId: gid, userId: uid, limit: 30 });
    const ctxBundle = collectMemberContextBundle({
      groupId: gid,
      userId: uid,
      nickname: profile?.nickname || '',
      ownLimit: 80,
      contextLimit: 80,
    });
    const behaviorStats = computeMemberBehaviorStats({
      ownEvents: ctxBundle.ownEvents,
      contextEvents: ctxBundle.mentionEvents,
      uid,
    });
    const affectionLogs = listAffectionLogs({ groupId: gid, userId: uid, limit: 30 });
    return {
      ok: true,
      linkedIdentity,
      profile,
      publicFacts,
      dmFacts,
      archivedFacts,
      relations,
      recalls,
      audits,
      affectionLogs,
      events,
      behaviorStats,
    };
  }

  function collectMemberContextBundle({
    groupId = '',
    userId = '',
    nickname = '',
    ownLimit = 60,
    contextLimit = 85,
  } = {}) {
    if (ctx.closed) return { ownEvents: [], mentionEvents: [], dialogueEvents: [], peerDirectory: [] };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ownEvents: [], mentionEvents: [], dialogueEvents: [], peerDirectory: [] };

    const ownEvents = listMemberEvents({ groupId: gid, userId: uid, limit: ownLimit }).filter((m) => !m.isSelf);
    const mapRow = (r) => ({
      id: Number(r.id) || 0,
      scope: String(r.scope || ''),
      groupId: String(r.group_id || ''),
      userId: String(r.user_id || ''),
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: String(r.text || ''),
      isSelf: Boolean(r.is_self),
      createdAt: Number(r.created_at) || 0,
    });

    if (isPrivateProfileGroupId(gid)) {
      const dmScope = isWechatGroupId(gid) ? `wechat:private:${uid}` : `private:${uid}`;
      const dmRows = db.prepare(`
        SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
        FROM raw_events
        WHERE scope = ? OR (group_id = ? AND user_id = ?)
        ORDER BY created_at DESC, id DESC
        LIMIT ?
      `).all(dmScope, gid, uid, contextLimit).map(mapRow).reverse();
      return {
        ownEvents,
        mentionEvents: dmRows.filter((e) => e.userId !== uid),
        dialogueEvents: dmRows,
        peerDirectory: [],
      };
    }

    const byId = new Map();
    for (const ev of ownEvents) {
      if (ev.id) byId.set(ev.id, ev);
    }

    // 1. 拉取本人最近 24 条发言前后的紧邻群聊上下文，还原真实问答与吐槽链路
    const stmtAround = db.prepare(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      WHERE group_id = ? AND id BETWEEN ? AND ?
      ORDER BY id ASC
    `);
    for (const ev of ownEvents.slice(0, 24)) {
      if (!ev.id) continue;
      const nearby = stmtAround.all(gid, Math.max(1, ev.id - 2), ev.id + 3).map(mapRow);
      for (const n of nearby) {
        if (Math.abs((n.createdAt || 0) - (ev.createdAt || 0)) <= 20 * 60 * 1000) {
          byId.set(n.id, n);
        }
      }
    }

    // 2. 拉取群里 @TA、提及 TA 昵称词根或呼唤明确称呼外号的消息（严禁裸单字 LIKE '%字%' 误捞无关群友对话挤掉本人发言）
    const cleanNick = sanitizeDisplayName(nickname, 40);
    const { phrases, chars } = extractNicknameRoots(cleanNick);
    const likePatterns = new Set();
    const escLike = (s) => String(s || '').replace(/[\\%_]/g, '\\$&');
    if (uid && /^\d+$/.test(uid)) likePatterns.add(`%${uid}%`);
    if (cleanNick && cleanNick.length >= 2) likePatterns.add(`%${escLike(cleanNick.slice(0, 10))}%`);
    for (const p of phrases) {
      if (p.length >= 2) likePatterns.add(`%${escLike(p)}%`);
    }
    const GENERIC_PREFIX_SUFFIX_CHARS = new Set([...'的了是一人大小老阿哥姐子儿我你他她它']);
    for (const ch of chars) {
      if (GENERIC_PREFIX_SUFFIX_CHARS.has(ch)) continue;
      for (const suf of ['哥', '姐', '神', '总', '佬', '皇', '帝', '宝', '酱']) {
        likePatterns.add(`%${escLike(ch + suf)}%`);
      }
      for (const pre of ['老', '阿', '小', '大']) {
        likePatterns.add(`%${escLike(pre + ch)}%`);
      }
      if (likePatterns.size >= 14) break;
    }

    const coreIds = new Set(byId.keys());
    const mentionMap = new Map();
    const patArr = [...likePatterns].slice(0, 14);
    if (patArr.length > 0) {
      const orSql = patArr.map(() => "text LIKE ? ESCAPE '\\'").join(' OR ');
      const mentionRows = db.prepare(`
        SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
        FROM raw_events
        WHERE group_id = ? AND user_id <> ? AND (${orSql})
        ORDER BY id DESC
        LIMIT 30
      `).all(gid, uid, ...patArr).map(mapRow);
      for (const m of mentionRows) {
        mentionMap.set(m.id, m);
      }
    }

    // 保底锁定目标成员本人的发言及紧邻上下文窗口，剩余配额再填入提及消息，严防他人消息把本人发言挤出窗口
    const coreEvents = [...coreIds].map((id) => byId.get(id)).filter(Boolean)
      .sort((a, b) => (a.id - b.id) || (a.createdAt - b.createdAt))
      .slice(-contextLimit);
    const mergedMap = new Map(coreEvents.map((e) => [e.id, e]));
    if (mergedMap.size < contextLimit) {
      for (const m of mentionMap.values()) {
        if (mergedMap.size >= contextLimit) break;
        if (!mergedMap.has(m.id)) mergedMap.set(m.id, m);
      }
    }
    const dialogueEvents = [...mergedMap.values()]
      .sort((a, b) => (a.id - b.id) || (a.createdAt - b.createdAt))
      .slice(-contextLimit);

    const peerMap = new Map();
    for (const ev of dialogueEvents) {
      if (ev.isSelf || !ev.userId || ev.userId === uid || !/^\d{5,20}$/.test(ev.userId)) continue;
      if (!peerMap.has(ev.userId) && ev.nickname) {
        peerMap.set(ev.userId, ev.nickname);
      }
    }
    const peerDirectory = [...peerMap.entries()].slice(0, 16).map(([peerUid, peerNick]) => ({
      userId: peerUid,
      nickname: peerNick,
    }));

    return {
      ownEvents,
      mentionEvents: [...mentionMap.values()],
      dialogueEvents,
      peerDirectory,
    };
  }

  /**
   * 专供好感度评估使用的「真实双向互动上下文提取器」：
   * 只统计并优先抽取目标成员与机器人本体（is_self=1）在时间与顺序上真实同场对话的片段，
   * 杜绝大群潜水围观时把群友跟别人水群误判成“跟我很熟”。
   */
  function collectDirectBotInteractionBundle({
    groupId = '',
    userId = '',
    nickname = '',
    windowRadius = 3,
    maxGapMs = 15 * 60 * 1000,
    maxEvents = 36,
  } = {}) {
    if (ctx.closed) {
      return { directTurnsWithBot: 0, botMentionCount: 0, botTotalInScope: 0, userTotalInScope: 0, dialogueEvents: [] };
    }
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) {
      return { directTurnsWithBot: 0, botMentionCount: 0, botTotalInScope: 0, userTotalInScope: 0, dialogueEvents: [] };
    }
    const isPriv = isPrivateProfileGroupId(gid);
    const sc = isPriv
      ? (isWechatGroupId(gid) ? `wechat:private:${uid}` : `private:${uid}`)
      : (isWechatGroupId(gid) ? `wechat:group:${gid.replace(/^wechat:/i, '')}` : `group:${gid}`);
    const rows = db.prepare(`
      SELECT id, scope, group_id, user_id, nickname, text, is_self, created_at
      FROM raw_events
      WHERE scope = ?
      ORDER BY id ASC
    `).all(sc);

    const mapRow = (r) => ({
      id: Number(r.id) || 0,
      scope: String(r.scope || ''),
      groupId: String(r.group_id || ''),
      userId: String(r.user_id || ''),
      nickname: sanitizeDisplayName(r.nickname, 40),
      text: String(r.text || ''),
      isSelf: Boolean(r.is_self),
      createdAt: Number(r.created_at) || 0,
    });

    if (isPriv) {
      const mapped = rows.map(mapRow);
      const userCnt = mapped.filter((e) => !e.isSelf).length;
      const botCnt = mapped.filter((e) => e.isSelf).length;
      return {
        directTurnsWithBot: userCnt,
        botMentionCount: botCnt,
        botTotalInScope: botCnt,
        userTotalInScope: userCnt,
        dialogueEvents: mapped.slice(-maxEvents),
      };
    }

    const cleanNick = sanitizeDisplayName(nickname, 40);
    const shortNick = cleanNick.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').slice(0, 6);
    const radius = Math.max(1, Math.min(6, Number(windowRadius) || 3));
    let botTotalInScope = 0;
    let userTotalInScope = 0;
    let botMentionCount = 0;
    let directTurnsWithBot = 0;
    const pickedIdx = new Set();

    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      if (r.is_self) {
        botTotalInScope += 1;
        if (shortNick.length >= 2 && String(r.text || '').includes(shortNick)) {
          botMentionCount += 1;
          for (let j = Math.max(0, i - 1); j <= Math.min(rows.length - 1, i + 1); j += 1) {
            if (Math.abs((Number(rows[j].created_at) || 0) - (Number(r.created_at) || 0)) <= maxGapMs) {
              pickedIdx.add(j);
            }
          }
        }
        continue;
      }
      if (String(r.user_id || '') !== uid) continue;
      userTotalInScope += 1;
      const ts = Number(r.created_at) || 0;
      let nearBot = false;
      for (let j = Math.max(0, i - radius); j <= Math.min(rows.length - 1, i + radius); j += 1) {
        if (j === i) continue;
        if (rows[j].is_self && Math.abs((Number(rows[j].created_at) || 0) - ts) <= maxGapMs) {
          nearBot = true;
          break;
        }
      }
      if (nearBot) {
        directTurnsWithBot += 1;
        for (let j = Math.max(0, i - 2); j <= Math.min(rows.length - 1, i + 2); j += 1) {
          if (Math.abs((Number(rows[j].created_at) || 0) - ts) <= maxGapMs) {
            pickedIdx.add(j);
          }
        }
      }
    }

    const sortedIdx = [...pickedIdx].sort((a, b) => a - b);
    const dialogueEvents = sortedIdx.slice(-maxEvents).map((idx) => mapRow(rows[idx]));
    return {
      directTurnsWithBot,
      botMentionCount,
      botTotalInScope,
      userTotalInScope,
      dialogueEvents,
    };
  }

  function consolidateMember({
    groupId = '',
    userId = '',
    nowMs = Date.now(),
    llmResult = null,
    forceOverwrite = false,
  } = {}) {
    if (ctx.closed) return { ok: false, tagsAdded: 0 };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false, tagsAdded: 0 };
    const cur = db.prepare(`
      SELECT nickname, relation, relation_source, aliases_json, tags_json, summary, summary_source, jokes_json,
             dm_relation, dm_relation_source, dm_summary, dm_summary_source, msg_count, interaction_count, affinity
      FROM member_profiles WHERE group_id = ? AND user_id = ?
    `).get(gid, uid);
    if (!cur) return { ok: false, tagsAdded: 0 };

    const isPrivate = isPrivateProfileGroupId(gid);
    const ctxBundle = collectMemberContextBundle({
      groupId: gid,
      userId: uid,
      nickname: cur.nickname || '',
      ownLimit: 80,
      contextLimit: 85,
    });
    const events = ctxBundle.ownEvents;
    const msgs = events.map((m) => m.text);
    const timestamps = events.map((m) => m.createdAt || m.ts);

    // 1. 清洗旧标签 + 合并 LLM / 规则提取出的兴趣标签（LLM 有结果时优先采用 LLM 标签，避免机械分词喧宾夺主）
    const oldTags = safeParseJsonArray(cur.tags_json, 8);
    const cleanOldTags = oldTags.filter((t) => isCleanTagToken(t));
    const dirtyTagsRemoved = oldTags.length - cleanOldTags.length;
    const llmTags = Array.isArray(llmResult?.tags)
      ? llmResult.tags.map((t) => String(t || '').trim()).filter((t) => isCleanTagToken(t))
      : [];
    const ruleTags = extractInterestTagsFromTexts(msgs, 5);
    const tagPool = llmTags.length >= 2
      ? [...llmTags, ...cleanOldTags, ...ruleTags.slice(0, 2)]
      : [...cleanOldTags, ...llmTags, ...ruleTags];
    const dedupedTags = [];
    for (const t of tagPool) {
      const low = t.toLowerCase();
      if (dedupedTags.some((x) => x.toLowerCase() === low)) continue;
      // 若已有更具体完整标签包含该短词（如已有「IMAX观影」则跳过孤立旧词「imax」），避免同义冗余
      if (dedupedTags.some((x) => x.length > t.length && x.toLowerCase().includes(low))) continue;
      // 若新词本身比已入列短词更完整，替换掉短词
      const subIdx = dedupedTags.findIndex((x) => t.length > x.length && low.includes(x.toLowerCase()));
      if (subIdx >= 0) {
        dedupedTags[subIdx] = t;
      } else {
        dedupedTags.push(t);
      }
    }
    const mergedTags = dedupedTags.slice(0, 8);
    const oldTagSet = new Set(cleanOldTags);
    const tagsAdded = mergedTags.filter((t) => !oldTagSet.has(t)).length;

    // 2. 合并别名/称呼（结合 LLM 识别 + 群聊上下文高频称呼如「圣哥」「大圣」）与共同梗
    const cleanNick = sanitizeDisplayName(cur.nickname, 40);
    const oldAliases = safeParseJsonArray(cur.aliases_json, 8)
      .map((a) => String(a || '').trim())
      .filter((a) => a && a !== cleanNick && !STOP_TAGS.has(a.toLowerCase()));
    const llmAliases = Array.isArray(llmResult?.aliases)
      ? llmResult.aliases
        .map((a) => String(a || '').trim().slice(0, 24))
        .filter((a) => a && a !== cleanNick && !/^(?:哈基米|猫猫|猫娘|机器人)$/.test(a))
      : [];
    const ruleAliases = extractMemberAliasesFromContext({
      nickname: cleanNick,
      ownTexts: msgs,
      contextEvents: ctxBundle.dialogueEvents.filter((e) => e.userId !== uid),
      limit: 5,
    });
    const mergedAliases = [...new Set([...oldAliases, ...llmAliases, ...ruleAliases])].slice(0, 8);
    const oldAliasSet = new Set(oldAliases);
    const aliasesAdded = mergedAliases.filter((a) => !oldAliasSet.has(a)).length;

    const oldJokes = safeParseJsonArray(cur.jokes_json, 12);
    const llmJokes = Array.isArray(llmResult?.jokes)
      ? llmResult.jokes.map((j) => String(j || '').trim().slice(0, 80)).filter((j) => j.length >= 2)
      : [];
    const mergedJokes = [...new Set([...oldJokes, ...llmJokes])].slice(0, 12);
    const jokesAdded = Math.max(0, mergedJokes.length - oldJokes.length);

    // 3. 关系与立体画像摘要：AI 生成与规则模板在后续整理时自动随最新偏好/标签/梗保鲜刷新，严格保护人工手工填写（manual）不被覆盖
    const existingRelation = String(isPrivate ? (cur.dm_relation || '') : (cur.relation || '')).trim();
    const existingSummary = String(isPrivate ? (cur.dm_summary || '') : (cur.summary || '')).trim();
    const existingRelationSource = String(isPrivate ? (cur.dm_relation_source || '') : (cur.relation_source || '')).trim();
    const existingSummarySource = String(isPrivate ? (cur.dm_summary_source || '') : (cur.summary_source || '')).trim();

    const isAutoRuleRelation = AUTO_RULE_RELATIONS.has(existingRelation) || existingRelationSource === 'rule';
    const llmRelationText = String(llmResult?.relation || '').trim().slice(0, 40);
    const canOverwriteRelation = forceOverwrite
      || !existingRelation
      || (Boolean(llmRelationText) && (isAutoRuleRelation || existingRelationSource !== 'manual'));
    let inferredRelation = canOverwriteRelation ? llmRelationText : '';
    let nextRelationSource = existingRelationSource;
    if (inferredRelation) {
      nextRelationSource = 'llm';
    } else if (!existingRelation) {
      const msgCnt = Math.max(Number(cur.msg_count) || 0, msgs.length);
      const interCnt = Number(cur.interaction_count) || 0;
      if (isPrivate) {
        inferredRelation = interCnt >= 5 || msgCnt >= 20 ? '私聊常联系好友' : '私聊认识的好友';
      } else if (interCnt >= 5 || msgCnt >= 40) {
        inferredRelation = '高频互动活跃群友';
      } else if (msgCnt >= 10) {
        inferredRelation = '熟识群友';
      } else if (msgCnt > 0) {
        inferredRelation = '群里冒泡群友';
      }
      if (inferredRelation) nextRelationSource = 'rule';
    }
    const finalRelation = canOverwriteRelation ? (inferredRelation || existingRelation) : existingRelation;
    const relationUpdated = Boolean(finalRelation) && finalRelation !== existingRelation;

    const AUTO_RULE_SUMMARY_RE = /^(?:私聊好友|私聊常联系好友|私聊认识的好友|高频互动活跃群友|熟识群友|群里冒泡群友|群聊成员)(?:（群内常称[^）]*）)?（累计 \d+ 条发言/;
    const isAutoRuleSummary = AUTO_RULE_SUMMARY_RE.test(existingSummary) || existingSummarySource === 'rule';
    const llmSummaryText = String(llmResult?.summary || '').trim().slice(0, 240);
    const ruleSummaryNeedsRefresh = isAutoRuleSummary
      && (tagsAdded > 0 || aliasesAdded > 0 || dirtyTagsRemoved > 0 || jokesAdded > 0);
    const canOverwriteSummary = forceOverwrite
      || !existingSummary
      || (Boolean(llmSummaryText) && (isAutoRuleSummary || existingSummarySource !== 'manual'))
      || ruleSummaryNeedsRefresh;
    let inferredSummary = canOverwriteSummary ? llmSummaryText : '';
    let nextSummarySource = existingSummarySource;
    if (inferredSummary) {
      nextSummarySource = 'llm';
    } else if (canOverwriteSummary && (msgs.length > 0 || mergedTags.length > 0 || Number(cur.msg_count) > 0)) {
      const msgCnt = Math.max(Number(cur.msg_count) || 0, msgs.length);
      const slot = summarizeActiveTimeSlot(timestamps);
      const slotPart = slot ? `，多在${slot}活跃` : '';
      const aliasPart = mergedAliases.length ? `（群内常称「${mergedAliases.slice(0, 2).join(' / ')}」）` : '';
      const topicPart = mergedTags.length ? `，近期常聊 ${mergedTags.slice(0, 4).join('、')}` : '';
      const prefix = isPrivate ? '私聊好友' : (finalRelation || '群聊成员');
      inferredSummary = `${prefix}${aliasPart}（累计 ${msgCnt} 条发言${slotPart}）${topicPart}。`.slice(0, 240);
      if (inferredSummary) nextSummarySource = 'rule';
    }
    const finalSummary = canOverwriteSummary ? (inferredSummary || existingSummary) : existingSummary;
    const summaryUpdated = Boolean(inferredSummary) && finalSummary !== existingSummary;

    // 4. 客观事实与偏好（支持长期特征 fact 与短期事件 episodic）：LLM 提炼优先 + 0 Token 自述兜底
    const scope = formatProfileScope(gid, uid);
    const visibility = isPrivate ? 'dm' : 'public';
    const llmFactList = Array.isArray(llmResult?.facts) ? llmResult.facts : [];
    const llmFactSet = new Set(llmFactList);
    const candidateFacts = [
      ...llmFactList,
      ...extractMemberFactsFromTexts(msgs, 4),
    ];
    let factsAdded = 0;
    const seenFactContent = new Set();
    for (const f of candidateFacts) {
      if (factsAdded >= 8) break;
      const content = String(f?.content || '').trim().slice(0, 180);
      if (!content || seenFactContent.has(content)) continue;
      seenFactContent.add(content);
      const rawKind = String(f?.kind || 'fact').trim().toLowerCase();
      const factKind = rawKind === 'episodic' ? 'episodic' : 'fact';
      const added = addFact({
        scope,
        kind: factKind,
        category: String(f?.category || '喜好').trim().slice(0, 16) || '喜好',
        factKey: String(f?.factKey || '').trim().slice(0, 40),
        eventDate: String(f?.eventDate || f?.occurredAt || '').trim().slice(0, 24),
        ownerUid: uid,
        visibility,
        content,
        importance: Math.min(5, Math.max(1, Math.round(Number(f?.importance) || 3))),
        nowMs,
        source: llmFactSet.has(f) ? 'member_llm' : 'member_rule',
      });
      if (added?.ok && added?.id && !added?.merged) {
        factsAdded += 1;
      }
    }

    // 5. 人物关系图谱（群友之间的高频互动关系，去重更新）
    let relationsAdded = 0;
    if (!isPrivate && Array.isArray(llmResult?.relations) && llmResult.relations.length > 0) {
      const validPeerMap = new Map(ctxBundle.peerDirectory.map((p) => [p.userId, p.nickname]));
      const existingRels = db.prepare(`SELECT id, target_uid, target_name, relation FROM member_relations WHERE owner_uid = ? AND scope = ?`).all(uid, scope);
      for (const rel of llmResult.relations.slice(0, 4)) {
        const tUid = String(rel?.targetUid || '').replace(/\D/g, '');
        const tName = sanitizeDisplayName(rel?.targetName || validPeerMap.get(tUid) || '', 40);
        const relLabel = String(rel?.relation || '').trim().slice(0, 32);
        const relNote = String(rel?.note || '').trim().slice(0, 120);
        if (!relLabel || (!tUid && !tName)) continue;
        if (tUid === uid) continue;
        // 若提供了数字 QQ，必须在真实群友目录中存在，严防模型编造 QQ 号
        if (tUid && validPeerMap.size > 0 && !validPeerMap.has(tUid)) continue;
        if (/^(?:哈基米|猫猫|猫娘|bot)$/i.test(tName)) continue;
        const dup = existingRels.find((er) => (tUid && er.target_uid === tUid) || (tName && er.target_name === tName));
        if (dup) {
          db.prepare(`UPDATE member_relations SET relation = ?, note = CASE WHEN ? <> '' THEN ? ELSE note END, updated_at = ? WHERE id = ?`)
            .run(relLabel, relNote, relNote, nowMs, dup.id);
        } else {
          const rAdd = upsertRelation({
            scope,
            ownerUid: uid,
            targetUid: tUid,
            targetName: tName,
            relation: relLabel,
            note: relNote,
            nowMs,
          });
          if (rAdd?.ok) {
            relationsAdded += 1;
            existingRels.push({ id: rAdd.id, target_uid: tUid, target_name: tName, relation: relLabel });
          }
        }
      }
    }

    if (isPrivate) {
      db.prepare(`
        UPDATE member_profiles
        SET tags_json = ?, aliases_json = ?, jokes_json = ?, dm_relation = ?, dm_relation_source = ?, dm_summary = ?, dm_summary_source = ?, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedAliases),
        JSON.stringify(mergedJokes),
        finalRelation,
        nextRelationSource,
        finalSummary,
        nextSummarySource,
        nowMs,
        gid,
        uid,
      );
    } else {
      db.prepare(`
        UPDATE member_profiles
        SET tags_json = ?, aliases_json = ?, jokes_json = ?, relation = ?, relation_source = ?, summary = ?, summary_source = ?, updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        JSON.stringify(mergedTags),
        JSON.stringify(mergedAliases),
        JSON.stringify(mergedJokes),
        finalRelation,
        nextRelationSource,
        finalSummary,
        nextSummarySource,
        nowMs,
        gid,
        uid,
      );
    }

    const mode = llmResult ? 'llm' : 'rule';
    writeAudit(
      'consolidate',
      'profile',
      scope,
      uid,
      `单人画像整理(${mode})：标签+${tagsAdded}(清脏${dirtyTagsRemoved})，称呼+${aliasesAdded}，事实+${factsAdded}，梗+${jokesAdded}，关系+${relationsAdded}`,
      nowMs,
    );
    return {
      ok: true,
      mode,
      tagsAdded,
      dirtyTagsRemoved,
      aliasesAdded,
      jokesAdded,
      factsAdded,
      relationsAdded,
      relationUpdated,
      summaryUpdated,
      tags: mergedTags,
      aliases: mergedAliases,
      jokes: mergedJokes,
      relation: finalRelation,
      summary: finalSummary,
    };
  }

  /**
   * 异步单人画像整理：自动采集本人发言 + 群聊互动上下文送入 LLM 深度归纳；失败时回退增强版 0 Token 规则。
   */
  async function consolidateMemberAsync({
    groupId = '',
    userId = '',
    nowMs = Date.now(),
    llmConsolidate = null,
    forceOverwrite = false,
    recordDlqOnError = true,
    offThreadSanitizeFn = null,
  } = {}) {
    if (ctx.closed) return { ok: false, tagsAdded: 0 };
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : (rawUid.replace(/\D/g, '') || rawUid);
    if (!gid || !uid) return { ok: false, tagsAdded: 0 };

    let llmResult = null;
    let llmFallbackReason = '';
    let dlqId = 0;
    if (typeof llmConsolidate === 'function') {
      const cur = db.prepare(`
        SELECT nickname, relation, aliases_json, tags_json, summary, jokes_json, dm_relation, dm_summary, msg_count, interaction_count, affinity
        FROM member_profiles WHERE group_id = ? AND user_id = ?
      `).get(gid, uid);
      if (cur) {
        const ctxBundle = collectMemberContextBundle({
          groupId: gid,
          userId: uid,
          nickname: cur.nickname || '',
          ownLimit: 60,
          contextLimit: 85,
        });
        if (ctxBundle.ownEvents.length >= 1 || ctxBundle.dialogueEvents.length >= 2) {
          const scopeKey = formatProfileScope(gid, uid);
          let fwDialogue = null;
          if (typeof offThreadSanitizeFn === 'function') {
            try {
              const off = await offThreadSanitizeFn(ctxBundle.dialogueEvents);
              if (Array.isArray(off?.events)) fwDialogue = { events: off.events };
            } catch {}
          }
          if (!fwDialogue) fwDialogue = filterEventsWithAntiFeedbackFirewall(ctxBundle.dialogueEvents);
          try {
            const isPrivate = isPrivateProfileGroupId(gid);
            const existingFacts = isPrivate
              ? db.prepare(`
                  SELECT category, fact_key AS factKey, content FROM memory_facts
                  WHERE archived = 0 AND (owner_uid = ? OR scope = ?) AND COALESCE(visibility, 'public') = 'dm'
                  ORDER BY importance DESC, updated_at DESC LIMIT 20
                `).all(uid, scopeKey)
              : db.prepare(`
                  SELECT category, fact_key AS factKey, content FROM memory_facts
                  WHERE archived = 0 AND owner_uid = ? AND scope IN (?, 'global')
                    AND COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'
                  ORDER BY importance DESC, updated_at DESC LIMIT 20
                `).all(uid, scopeKey);
            llmResult = await llmConsolidate({
              groupId: gid,
              userId: uid,
              nickname: sanitizeDisplayName(cur.nickname, 40) || uid,
              messages: ctxBundle.ownEvents.map((e) => ({ text: e.text, ts: e.createdAt })),
              dialogueEvents: fwDialogue.events,
              peerDirectory: ctxBundle.peerDirectory,
              existingFacts,
              stats: {
                msgCount: Math.max(Number(cur.msg_count) || 0, ctxBundle.ownEvents.length),
                interactionCount: Number(cur.interaction_count) || 0,
                affinity: Number(cur.affinity) || 0,
              },
              currentProfile: {
                scope: scopeKey,
                relation: isPrivate ? cur.dm_relation : cur.relation,
                summary: isPrivate ? cur.dm_summary : cur.summary,
                aliases: safeParseJsonArray(cur.aliases_json, 8).filter((a) => !STOP_TAGS.has(String(a || '').toLowerCase())),
                tags: safeParseJsonArray(cur.tags_json, 8).filter((t) => isCleanTagToken(t)),
                jokes: safeParseJsonArray(cur.jokes_json, 12),
              },
            });
          } catch (err) {
            llmFallbackReason = String(err?.message ?? err).slice(0, 160);
            if (recordDlqOnError) {
              const dlqRes = enqueueDlq({
                taskType: 'member_consolidate_llm',
                scope: scopeKey,
                groupId: gid,
                userId: uid,
                payload: { groupId: gid, userId: uid },
                errorMessage: llmFallbackReason,
                nowMs,
              });
              if (dlqRes.ok) dlqId = dlqRes.id;
            }
            log(`[memory-sqlite] 单人画像语义归纳降级为本地规则${dlqId ? ` (已入 DLQ #${dlqId})` : ''}: ${llmFallbackReason}`);
          }
        }
      }
    }
    const res = consolidateMember({ groupId: gid, userId: uid, nowMs, llmResult, forceOverwrite });
    if (llmFallbackReason) {
      res.llmFallbackReason = llmFallbackReason;
      if (dlqId) res.dlqId = dlqId;
    }
    try { rebuildWikiPages({ nowMs, maxPages: 16 }); } catch {}
    return res;
  }

  return {
    upsertProfile,
    deleteProfile,
    listMemberEvents,
    listUnconsolidatedProfiles,
    listProfiles,
    resolveTargetMember,
    upsertRelation,
    deleteRelation,
    getGroupMemory,
    saveGroupMemory,
    getGroupDetail,
    getMemberDetail,
    collectMemberContextBundle,
    collectDirectBotInteractionBundle,
    consolidateMember,
    consolidateMemberAsync,
  };
}
