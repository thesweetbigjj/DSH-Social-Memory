/**
 * 好感度系统、跨群统一融合、阻尼与变更日志 (src/sqlite/affection.js)
 */
import {
  AFFECTION_STAGES,
  computeAntiSpamMultiplier,
  computeDampedAffectionDelta,
  computeMoodMultiplier,
  getAffectionBeijingDate,
  resolveCompositeRelationshipProfile,
  resolveAffectionStage,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  sanitizeDisplayName,
  normalizeProfileGroupId,
  safeParseJsonArray,
  safeParseJsonObj,
} from './utils.js';

export function createAffectionModule(ctx) {
  const { db, getMoodState } = ctx;
  const writeAudit = (...args) => ctx.api.writeAudit(...args);
  const resolveOwnerQq = (...args) => ctx.api.resolveOwnerQq(...args);
  const resolveOwnerWechatId = (...args) => ctx.api.resolveOwnerWechatId(...args);
  const isNumericUserUid = (...args) => ctx.api.isNumericUserUid(...args);
  const isWechatGroupId = (...args) => ctx.api.isWechatGroupId(...args);
  const isPrivateProfileGroupId = (...args) => ctx.api.isPrivateProfileGroupId(...args);
  const formatProfileScope = (...args) => ctx.api.formatProfileScope(...args);
  const resolveActiveIdentityLinks = (...args) => ctx.api.resolveActiveIdentityLinks(...args);
  const getIdentityCluster = (...args) => ctx.api.getIdentityCluster(...args);
  const buildClusterWhereSql = (...args) => ctx.api.buildClusterWhereSql(...args);
  const isMergedOwner = (...args) => ctx.api.isMergedOwner(...args);
  const isMergedUser = (...args) => ctx.api.isMergedUser(...args);
  const getAffectionConfig = (...args) => ctx.api.getAffectionConfig(...args);
  const upsertProfile = (...args) => ctx.api.upsertProfile(...args);
  const listProfiles = (...args) => ctx.api.listProfiles(...args);
  const resolveTargetMember = (...args) => ctx.api.resolveTargetMember(...args);

  function syncUserAffectionRows(uid, snapshot = {}, sourceGroupId = '') {
    const isWc = isWechatGroupId(sourceGroupId);
    if (ctx.closed || !isMergedUser(uid, isWc)) return 0;
    const cleanUid = String(uid).trim();
    const { members } = getIdentityCluster(cleanUid, isWc);
    const where = buildClusterWhereSql(members, 'user_id', 'group_id');
    const rows = db.prepare(`SELECT group_id, user_id FROM member_profiles WHERE ${where.sql}`).all(...where.args);
    if (!rows.length) return 0;
    const aff = roundAffectionScore(snapshot.affinity ?? 0);
    const tru = roundDimensionScore(snapshot.trust ?? 0);
    const intm = roundDimensionScore(snapshot.intimacy ?? 0);
    const locked = snapshot.affinity_locked ? 1 : 0;
    const note = String(snapshot.affinity_note || '').slice(0, 120);
    const updatedAt = Number(snapshot.affinity_updated_at) || 0;
    const streakDays = Math.max(0, Math.round(Number(snapshot.streak_days) || 0));
    const lastDate = String(snapshot.last_interaction_date || '').slice(0, 16);
    const impJson = typeof snapshot.emotion_imprint_json === 'string'
      ? snapshot.emotion_imprint_json
      : JSON.stringify(snapshot.emotion_imprint_json || {});
    const msJson = typeof snapshot.milestones_json === 'string'
      ? snapshot.milestones_json
      : JSON.stringify(Array.isArray(snapshot.milestones_json) ? snapshot.milestones_json : []);
    const res = db.prepare(`
      UPDATE member_profiles SET
        affinity = ?,
        trust = ?,
        intimacy = ?,
        affinity_locked = ?,
        affinity_note = ?,
        affinity_updated_at = ?,
        streak_days = ?,
        last_interaction_date = ?,
        emotion_imprint_json = ?,
        milestones_json = ?
      WHERE ${where.sql}
    `).run(aff, tru, intm, locked, note, updatedAt, streakDays, lastDate, impJson, msJson, ...where.args);
    return Number(res.changes) || 0;
  }

  function syncOwnerAffectionRows(uid, snapshot = {}, sourceGroupId = '') {
    return syncUserAffectionRows(uid, snapshot, sourceGroupId);
  }

  function mergeUserAffectionGroup(uid, isWechat = false) {
    const cleanUid = String(uid || '').trim();
    if (ctx.closed || !isNumericUserUid(cleanUid)) return { ok: true, mergedCount: 0 };
    const { members } = getIdentityCluster(cleanUid, isWechat);
    const where = buildClusterWhereSql(members, 'user_id', 'group_id');
    const rows = db.prepare(`SELECT * FROM member_profiles WHERE ${where.sql}`).all(...where.args);
    if (rows.length <= 1) return { ok: true, mergedCount: 0 };

    const lockedRows = rows.filter((r) => Boolean(r.affinity_locked));
    const authRow = lockedRows.length > 0
      ? lockedRows.sort((a, b) => (Number(b.affinity_updated_at) || 0) - (Number(a.affinity_updated_at) || 0))[0]
      : null;

    const bestAff = authRow
      ? roundAffectionScore(authRow.affinity)
      : Math.max(...rows.map((r) => roundAffectionScore(r.affinity)));
    const bestTrust = Math.max(...rows.map((r) => roundDimensionScore(r.trust)));
    const bestIntimacy = Math.max(...rows.map((r) => roundDimensionScore(r.intimacy)));
    const bestStreak = Math.max(...rows.map((r) => Number(r.streak_days) || 0));
    const dates = rows.map((r) => String(r.last_interaction_date || '')).filter(Boolean).sort();
    const bestDate = dates.length > 0 ? dates[dates.length - 1] : '';
    const latestAffTs = Math.max(...rows.map((r) => Number(r.affinity_updated_at) || 0));
    const bestNote = authRow
      ? String(authRow.affinity_note || '')
      : (rows.find((r) => String(r.affinity_note || '').trim())?.affinity_note || '');

    let latestImp = {};
    let latestImpAt = 0;
    for (const r of rows) {
      const imp = safeParseJsonObj(r.emotion_imprint_json);
      if (imp?.label && (Number(imp.createdAt) || 0) >= latestImpAt) {
        latestImp = imp;
        latestImpAt = Number(imp.createdAt) || 0;
      }
    }

    const msMap = new Map();
    for (const r of rows) {
      for (const m of safeParseJsonArray(r.milestones_json, 24)) {
        if (!m || !m.text) continue;
        const k = `${String(m.text).slice(0, 24)}:${Math.floor((Number(m.createdAt) || 0) / 60000)}`;
        if (!msMap.has(k)) msMap.set(k, m);
      }
    }
    const mergedMilestones = [...msMap.values()]
      .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0))
      .slice(-12);

    const changed = syncUserAffectionRows(cleanUid, {
      affinity: bestAff,
      trust: bestTrust,
      intimacy: bestIntimacy,
      affinity_locked: Boolean(authRow),
      affinity_note: bestNote,
      affinity_updated_at: latestAffTs,
      streak_days: bestStreak,
      last_interaction_date: bestDate,
      emotion_imprint_json: JSON.stringify(latestImp),
      milestones_json: JSON.stringify(mergedMilestones),
    }, isWechat ? 'wechat:merged' : '');
    return { ok: true, mergedCount: changed, affinity: bestAff, trust: bestTrust, intimacy: bestIntimacy };
  }

  function mergeOwnerAffectionNow() {
    if (ctx.closed || (ctx.affCfg.mergeOwnerAffection === false && ctx.affCfg.mergeAllUserAffection === false)) {
      return { ok: true, mergedCount: 0 };
    }
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    if (ownerQq) return mergeUserAffectionGroup(ownerQq, false);
    if (ownerWx) return mergeUserAffectionGroup(ownerWx, true);
    return { ok: true, mergedCount: 0 };
  }

  function mergeAllUsersAffectionNow() {
    if (ctx.closed) return { ok: true, mergedUsers: 0, mergedCount: 0 };
    let mergedUsers = 0;
    let mergedCount = 0;
    const visitedClusters = new Set();
    for (const link of resolveActiveIdentityLinks()) {
      if (link.isOwner && ctx.affCfg.mergeOwnerAffection === false && ctx.affCfg.mergeAllUserAffection === false) continue;
      const cKey = `link:${link.qq}:${link.wechat}`;
      if (visitedClusters.has(cKey)) continue;
      visitedClusters.add(cKey);
      visitedClusters.add(`qq:${link.qq}`);
      visitedClusters.add(`wechat:${link.wechat}`);
      const r = mergeUserAffectionGroup(link.qq, false);
      if ((r.mergedCount || 0) > 0) {
        mergedUsers += 1;
        mergedCount += r.mergedCount || 0;
      }
    }
    if (ctx.affCfg.mergeAllUserAffection === false) {
      const owRes = mergeOwnerAffectionNow();
      if (mergedUsers === 0 && (owRes.mergedCount || 0) > 0) {
        mergedUsers = 1;
        mergedCount = owRes.mergedCount || 0;
      }
      return { ok: true, mergedUsers, mergedCount };
    }
    const dupUsers = db.prepare(`
      SELECT DISTINCT user_id
      FROM member_profiles
      GROUP BY user_id
      HAVING COUNT(*) > 1
    `).all();
    for (const row of dupUsers) {
      const uid = String(row?.user_id || '').trim();
      if (!isNumericUserUid(uid)) continue;
      let userSynced = 0;
      if (!visitedClusters.has(`qq:${uid}`)) {
        visitedClusters.add(`qq:${uid}`);
        userSynced += mergeUserAffectionGroup(uid, false).mergedCount || 0;
      }
      if (!visitedClusters.has(`wechat:${uid}`)) {
        visitedClusters.add(`wechat:${uid}`);
        userSynced += mergeUserAffectionGroup(uid, true).mergedCount || 0;
      }
      if (userSynced > 0) {
        mergedUsers += 1;
        mergedCount += userSynced;
      }
    }
    return { ok: true, mergedUsers, mergedCount };
  }

  function insertAffectionLog({
    scope = '',
    groupId = '',
    userId = '',
    nickname = '',
    source = 'llm',
    rawDelta = 0,
    appliedDelta = 0,
    beforeScore = 0,
    afterScore = 0,
    stageKey = '',
    stageLabel = '',
    damped = false,
    damperNote = '',
    reason = '',
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return;
    try {
      const dateStr = getAffectionBeijingDate(nowMs);
      db.prepare(`
        INSERT INTO member_affection_logs(
          scope, group_id, user_id, nickname, source,
          raw_delta, applied_delta, before_score, after_score,
          stage_key, stage_label, damped, damper_note, reason, date_str, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        String(scope || '').slice(0, 64),
        String(groupId || '').slice(0, 32),
        String(userId || '').slice(0, 48),
        sanitizeDisplayName(nickname, 40),
        String(source || 'llm').slice(0, 24),
        Number(rawDelta) || 0,
        Number(appliedDelta) || 0,
        Number(beforeScore) || 0,
        Number(afterScore) || 0,
        String(stageKey || '').slice(0, 24),
        String(stageLabel || '').slice(0, 24),
        damped ? 1 : 0,
        String(damperNote || '').slice(0, 120),
        String(reason || '').trim().slice(0, 140),
        dateStr,
        Number(nowMs) || Date.now(),
      );
      const cnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM member_affection_logs`).get()?.c) || 0;
      if (cnt > 1000) {
        const cut = db.prepare(`SELECT id FROM member_affection_logs ORDER BY id DESC LIMIT 1 OFFSET 999`).get();
        if (cut?.id) db.prepare(`DELETE FROM member_affection_logs WHERE id < ?`).run(cut.id);
      }
    } catch {}
  }

  function listAffectionLogs({ groupId = '', userId = '', limit = 40 } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(200, Math.max(1, Number(limit) || 40));
    const gid = normalizeProfileGroupId(groupId);
    const rawUid = String(userId || '').trim();
    const uid = rawUid.startsWith('name:') ? rawUid : rawUid.replace(/\D/g, '');
    const clauses = [];
    const params = [];
    const isWcGid = gid ? isWechatGroupId(gid) : false;
    const mergedLogs = Boolean(gid && uid && isMergedUser(uid, isWcGid));
    if (gid && !mergedLogs) {
      clauses.push('group_id = ?');
      params.push(gid);
    }
    if (mergedLogs) {
      const cw = buildClusterWhereSql(getIdentityCluster(uid, isWcGid).members, 'user_id', 'group_id');
      clauses.push(cw.sql);
      params.push(...cw.args);
    } else if (uid) {
      clauses.push('user_id = ?');
      params.push(uid);
    }
    const whereSql = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return db.prepare(`
      SELECT * FROM member_affection_logs ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(...params, lim).map((r) => ({
      id: r.id,
      scope: r.scope,
      groupId: r.group_id,
      userId: r.user_id,
      nickname: sanitizeDisplayName(r.nickname, 40),
      source: r.source,
      rawDelta: Number(r.raw_delta) || 0,
      appliedDelta: Number(r.applied_delta) || 0,
      beforeScore: roundAffectionScore(r.before_score),
      afterScore: roundAffectionScore(r.after_score),
      stageKey: r.stage_key,
      stageLabel: r.stage_label,
      damped: Boolean(r.damped),
      damperNote: r.damper_note || '',
      reason: r.reason || '',
      dateStr: r.date_str || '',
      createdAt: Number(r.created_at) || 0,
    }));
  }

  /**
   * 管理员手动设置好感度分值与锁定状态（WebUI 专用，绕过自动阻尼，立即生效并记入审计账本）。
   */
  function setMemberAffection({
    groupId = '',
    userId = '',
    nickname = '',
    affinity = undefined,
    trust = undefined,
    intimacy = undefined,
    locked = undefined,
    note = undefined,
    clearImprint = false,
    reason = '控制台手动修改',
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed' };
    const target = resolveTargetMember({ groupId, userId, nickname });
    if (!target) return { ok: false, error: 'missing_target' };
    const { gid, uid, cur } = target;
    const wcFlag = isWechatGroupId(gid) ? 1 : 0;
    const mergedUser = isMergedUser(uid, Boolean(wcFlag));
    const cwSet = mergedUser ? buildClusterWhereSql(getIdentityCluster(uid, Boolean(wcFlag)).members, 'user_id', 'group_id') : null;
    const authCur = cur || (cwSet
      ? db.prepare(`
          SELECT * FROM member_profiles
          WHERE ${cwSet.sql}
          ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC LIMIT 1
        `).get(...cwSet.args)
      : null);
    const beforeScore = roundAffectionScore(authCur?.affinity ?? 0);
    const afterScore = affinity !== undefined && affinity !== null && affinity !== ''
      ? roundAffectionScore(affinity)
      : beforeScore;
    const afterTrust = trust !== undefined && trust !== null && trust !== ''
      ? roundDimensionScore(trust)
      : roundDimensionScore(authCur?.trust ?? 0);
    const afterIntimacy = intimacy !== undefined && intimacy !== null && intimacy !== ''
      ? roundDimensionScore(intimacy)
      : roundDimensionScore(authCur?.intimacy ?? 0);
    const nextLocked = locked !== undefined ? Boolean(locked) : Boolean(authCur?.affinity_locked);
    const nextNote = note !== undefined ? String(note || '').trim().slice(0, 120) : String(authCur?.affinity_note || '');

    upsertProfile({
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      affinity: afterScore,
      affinityLocked: nextLocked,
      affinityNote: nextNote,
      nowMs,
    });
    const nextImpJson = clearImprint ? '{}' : String(authCur?.emotion_imprint_json || '{}');
    const nextMsJson = String(authCur?.milestones_json || '[]');
    const nextStreak = Math.max(0, Number(authCur?.streak_days) || 0);
    const nextLastDate = String(authCur?.last_interaction_date || '');
    db.prepare(`
      UPDATE member_profiles
      SET trust = ?, intimacy = ?, emotion_imprint_json = ?, milestones_json = ?, streak_days = ?, last_interaction_date = ?
      WHERE group_id = ? AND user_id = ?
    `).run(afterTrust, afterIntimacy, nextImpJson, nextMsJson, nextStreak, nextLastDate, gid, uid);
    if (mergedUser) {
      const syncedRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
      if (syncedRow) syncUserAffectionRows(uid, syncedRow, gid);
    }

    const stage = resolveAffectionStage(afterScore);
    const scope = formatProfileScope(gid, uid);
    const delta = Math.round((afterScore - beforeScore) * 10) / 10;
    const logSource = (affinity !== undefined || trust !== undefined || intimacy !== undefined)
      ? 'manual'
      : (clearImprint ? 'manual' : (nextLocked ? 'lock' : 'unlock'));
    insertAffectionLog({
      scope,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      source: logSource,
      rawDelta: delta,
      appliedDelta: delta,
      beforeScore,
      afterScore,
      stageKey: stage.key,
      stageLabel: stage.label,
      damped: false,
      damperNote: nextLocked ? '🔒条目已锁定' : (locked === false ? '🔓已解除锁定' : (clearImprint ? '✨已清除情绪印记' : '')),
      reason: String(reason || (nextLocked ? '管理员锁定好感度' : '管理员手动设置')).slice(0, 120),
      nowMs,
    });
    writeAudit(
      'affection_manual',
      'profile',
      scope,
      uid,
      `手动设置 ${target.nickname}: 好感 ${beforeScore} -> ${afterScore}, 信任 ${afterTrust}, 亲密 ${afterIntimacy} [${stage.label}]${nextLocked ? ' 🔒锁定' : ''}`,
      nowMs,
    );
    return {
      ok: true,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      beforeScore,
      afterScore,
      trust: afterTrust,
      intimacy: afterIntimacy,
      appliedDelta: delta,
      locked: nextLocked,
      note: nextNote,
      stage,
      compositeProfile: resolveCompositeRelationshipProfile({ affinity: afterScore, trust: afterTrust, intimacy: afterIntimacy }),
      isOwnerMerged: isMergedOwner(uid, Boolean(wcFlag)),
      isAffectionMerged: mergedUser,
    };
  }

  /**
   * 动态应用多维好感度加减（心情效价联动 + 同日防刷边际递减 + 高好感阻尼防崩 + 熟人斗嘴免伤 + 里程碑与情绪印记沉淀 + ownerQQ 同步）。
   */
  function applyAffectionDelta({
    groupId = '',
    userId = '',
    nickname = '',
    delta = 0,
    trustDelta = undefined,
    intimacyDelta = undefined,
    emotionTag = '',
    emotionLabel = '',
    emotionHalfLifeHours = 24,
    milestone = '',
    reason = '',
    source = 'llm',
    isFriendlyBanter = false,
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed' };
    if (!ctx.affCfg.enabled) return { ok: false, skipped: true, reason: 'affection_disabled' };
    if (source !== 'manual' && !ctx.affCfg.llmEvalEnabled) {
      return { ok: false, skipped: true, reason: 'llm_eval_disabled' };
    }
    const target = resolveTargetMember({ groupId, userId, nickname });
    if (!target) return { ok: false, error: 'target_not_found' };
    const { gid, uid, cur } = target;
    const wcFlag = isWechatGroupId(gid) ? 1 : 0;
    const mergedUser = isMergedUser(uid, Boolean(wcFlag));
    const cwApply = buildClusterWhereSql(
      mergedUser ? getIdentityCluster(uid, Boolean(wcFlag)).members : [{ uid, wcFlag }],
      'user_id',
      'group_id',
    );
    const authCur = cur || (mergedUser
      ? db.prepare(`
          SELECT * FROM member_profiles
          WHERE ${cwApply.sql}
          ORDER BY affinity_locked DESC, affinity DESC, updated_at DESC LIMIT 1
        `).get(...cwApply.args)
      : null);
    const curScore = roundAffectionScore(authCur?.affinity ?? 0);
    const curTrust = roundDimensionScore(authCur?.trust ?? 0);
    const curIntimacy = roundDimensionScore(authCur?.intimacy ?? 0);
    const curStage = resolveAffectionStage(curScore);

    if (authCur?.affinity_locked) {
      return {
        ok: false,
        skipped: true,
        locked: true,
        reason: '该成员好感度条目已被锁定，跳过自动变更',
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        beforeScore: curScore,
        afterScore: curScore,
        trust: curTrust,
        intimacy: curIntimacy,
        appliedDelta: 0,
        stage: curStage,
      };
    }

    const dateStr = getAffectionBeijingDate(nowMs);
    const negRow = db.prepare(`
      SELECT COUNT(*) AS cnt, COALESCE(SUM(ABS(applied_delta)), 0) AS dropSum
      FROM member_affection_logs
      WHERE ${cwApply.sql} AND date_str = ? AND applied_delta < 0 AND source NOT IN ('manual', 'lock', 'unlock', 'decay')
    `).get(...cwApply.args, dateStr);
    const posRow = db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM member_affection_logs
      WHERE ${cwApply.sql} AND date_str = ? AND applied_delta > 0 AND source NOT IN ('manual', 'lock', 'unlock', 'decay')
    `).get(...cwApply.args, dateStr);

    const moodValence = (() => {
      try { return Number(getMoodState?.()?.valence) || 0; } catch { return 0; }
    })();
    const moodAdj = computeMoodMultiplier({ rawDelta: delta, moodValence, enabled: ctx.affCfg.moodLinkEnabled });
    const spamAdj = computeAntiSpamMultiplier({ rawDelta: delta, dailyPositiveCount: Number(posRow?.cnt) || 0, enabled: ctx.affCfg.antiSpamDiminish });
    const effectiveRaw = Number(delta) * moodAdj.multiplier * spamAdj.multiplier;

    const calc = computeDampedAffectionDelta({
      currentScore: curScore,
      rawDelta: effectiveRaw,
      config: ctx.affCfg,
      dailyNegativeCount: Number(negRow?.cnt) || 0,
      dailyNegativeDropUsed: Number(negRow?.dropSum) || 0,
      isFriendlyBanter: Boolean(isFriendlyBanter),
    });
    const rawDisplay = Math.round((Number(delta) || 0) * 10) / 10;
    if (moodAdj.note) calc.damperNotes.unshift(moodAdj.note);
    if (spamAdj.note) calc.damperNotes.unshift(spamAdj.note);

    const cleanReason = String(reason || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 120);

    // 同步计算信任度与亲密度变动（未显式传值时按实际生效好感增量平滑联动，避免重复叠加防刷阻尼）
    const hasExplicitTrust = trustDelta !== undefined && trustDelta !== null && trustDelta !== '' && Number.isFinite(Number(trustDelta));
    const trustKeywordBoost = /守信|靠谱|护短|撑腰|秘密|倾诉|交心|帮忙|兑现|说到做到|保护|救场|安慰|坦诚|偏心|记挂|信任|依赖/.test(cleanReason);
    let effTrustD = 0;
    if (hasExplicitTrust) {
      const clampedTrust = Math.max(-20, Math.min(20, Number(trustDelta)));
      effTrustD = clampedTrust > 0 ? clampedTrust * spamAdj.multiplier : clampedTrust;
    } else if (calc.appliedDelta >= 0.25) {
      const trustRatio = trustKeywordBoost ? 0.55 : 0.35;
      effTrustD = Math.min(trustKeywordBoost ? 2.0 : 1.6, Math.max(0.1, calc.appliedDelta * trustRatio));
    } else if (calc.appliedDelta <= -1.5 && !isFriendlyBanter) {
      effTrustD = Math.max(-2.5, calc.appliedDelta * 0.35);
    }
    const afterTrust = roundDimensionScore(curTrust + effTrustD);

    const hasExplicitIntimacy = intimacyDelta !== undefined && intimacyDelta !== null && intimacyDelta !== '' && Number.isFinite(Number(intimacyDelta));
    let effIntD = 0;
    if (hasExplicitIntimacy) {
      const clampedInt = Math.max(-20, Math.min(20, Number(intimacyDelta)));
      effIntD = clampedInt > 0 ? clampedInt * spamAdj.multiplier : clampedInt;
    } else if (calc.appliedDelta >= 0.2) {
      effIntD = Math.min(1.8, Math.max(0.1, calc.appliedDelta * 0.45));
    } else if (calc.appliedDelta <= -2 && !isFriendlyBanter) {
      effIntD = Math.max(-1.5, calc.appliedDelta * 0.25);
    }
    const afterIntimacy = roundDimensionScore(curIntimacy + effIntD);

    // 短期情绪印记 & 关系里程碑
    const cleanImpLabel = String(emotionLabel || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 24);
    let nextImpJson = String(authCur?.emotion_imprint_json || '{}');
    if (cleanImpLabel || Math.abs(calc.appliedDelta) >= 2) {
      const impTag = String(emotionTag || (calc.appliedDelta >= 0 ? 'happy' : 'annoyed')).slice(0, 16);
      const fallbackLabel = calc.appliedDelta >= 2
        ? (cleanReason.slice(0, 18) || '近期互动很暖心')
        : (cleanReason.slice(0, 18) || '对近期态度有点在意');
      nextImpJson = JSON.stringify({
        tag: impTag,
        label: cleanImpLabel || fallbackLabel,
        strength: Math.min(1, Math.max(0.5, Math.abs(calc.appliedDelta) / 4)),
        halfLifeHours: Math.max(1, Math.min(168, Number(emotionHalfLifeHours) || 24)),
        createdAt: nowMs,
      });
    }

    const prevMilestones = safeParseJsonArray(authCur?.milestones_json, 12);
    const cleanMsText = String(milestone || '').replace(/[\u0000-\u001f]+/g, ' ').trim().slice(0, 32);
    const autoMsText = cleanMsText
      || ((calc.stageChanged && calc.appliedDelta > 0) ? `关系升至「${calc.afterStage.label}」${cleanReason ? `：${cleanReason.slice(0, 18)}` : ''}` : '')
      || (Math.abs(calc.appliedDelta) >= 3 && cleanReason ? cleanReason.slice(0, 28) : '');
    let nextMsJson = JSON.stringify(prevMilestones);
    if (autoMsText && !prevMilestones.some((m) => m?.text === autoMsText)) {
      const updatedMs = [...prevMilestones, {
        text: autoMsText,
        delta: calc.appliedDelta,
        stage: calc.afterStage.label,
        createdAt: nowMs,
      }].slice(-12);
      nextMsJson = JSON.stringify(updatedMs);
    }

    if (!cur) {
      upsertProfile({
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        affinity: calc.afterScore,
        nowMs,
      });
    }
    if (!cur || Math.abs(calc.appliedDelta) >= 0.05 || afterTrust !== curTrust || afterIntimacy !== curIntimacy || cleanImpLabel || autoMsText) {
      db.prepare(`
        UPDATE member_profiles
        SET affinity = ?, trust = ?, intimacy = ?, emotion_imprint_json = ?, milestones_json = ?,
            affinity_updated_at = ?,
            nickname = CASE WHEN COALESCE(nickname_locked, 0) = 1 AND nickname <> '' THEN nickname WHEN ? <> '' THEN ? ELSE nickname END,
            updated_at = ?
        WHERE group_id = ? AND user_id = ?
      `).run(
        calc.afterScore,
        afterTrust,
        afterIntimacy,
        nextImpJson,
        nextMsJson,
        nowMs,
        target.nickname,
        target.nickname,
        nowMs,
        gid,
        uid,
      );
      if (mergedUser) {
        const latestRow = db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(gid, uid);
        if (latestRow) syncUserAffectionRows(uid, latestRow, gid);
      }
    }

    const scope = formatProfileScope(gid, uid);
    const damperNote = calc.damperNotes.join(' + ');
    const dampedAny = calc.damped || Math.abs(calc.appliedDelta - rawDisplay) >= 0.1;

    if (Math.abs(rawDisplay) >= 0.05) {
      insertAffectionLog({
        scope,
        groupId: gid,
        userId: uid,
        nickname: target.nickname,
        source,
        rawDelta: rawDisplay,
        appliedDelta: calc.appliedDelta,
        beforeScore: calc.beforeScore,
        afterScore: calc.afterScore,
        stageKey: calc.afterStage.key,
        stageLabel: calc.afterStage.label,
        damped: dampedAny,
        damperNote,
        reason: cleanReason,
        nowMs,
      });
      if (Math.abs(calc.appliedDelta) >= 0.05 || dampedAny) {
        const sign = calc.appliedDelta > 0 ? '+' : '';
        writeAudit(
          'affection',
          'profile',
          scope,
          uid,
          `${target.nickname}: ${calc.beforeScore} -> ${calc.afterScore} (${sign}${calc.appliedDelta}${damperNote ? `, ${damperNote}` : ''}) [${calc.afterStage.label}] ${cleanReason}`.slice(0, 220),
          nowMs,
        );
      }
    }

    return {
      ok: true,
      groupId: gid,
      userId: uid,
      nickname: target.nickname,
      rawDelta: rawDisplay,
      appliedDelta: calc.appliedDelta,
      beforeScore: calc.beforeScore,
      afterScore: calc.afterScore,
      trust: afterTrust,
      intimacy: afterIntimacy,
      stage: calc.afterStage,
      beforeStage: calc.beforeStage,
      afterStage: calc.afterStage,
      stageChanged: calc.stageChanged,
      compositeProfile: resolveCompositeRelationshipProfile({ affinity: calc.afterScore, trust: afterTrust, intimacy: afterIntimacy }),
      damped: dampedAny,
      damperNote,
      reason: cleanReason,
      isOwnerMerged: isMergedOwner(uid, Boolean(wcFlag)),
      isAffectionMerged: mergedUser,
    };
  }

  function getAffectionOverview({ groupId = '', stage = '', lockedOnly = false, query = '', limit = 120 } = {}) {
    if (ctx.closed) return { ok: false };
    const cleanGid = String(groupId || '').trim();
    const rawProfiles = listProfiles({
      groupId: cleanGid,
      limit: cleanGid ? Math.min(300, Math.max(20, Number(limit) || 120)) : 300,
    });
    // 全部范围视图下，已开启跨群/私聊或跨平台身份绑定的同人条目仅展示一行，避免重复臃肿
    let allProfiles = rawProfiles;
    if (!cleanGid) {
      const deduped = [];
      const mergedByUid = new Map();
      for (const p of rawProfiles) {
        const uid = String(p.userId || '').trim();
        const isMerged = Boolean(p.isOwnerMerged || p.isAffectionMerged);
        if (!isMerged || !uid) {
          deduped.push(p);
          continue;
        }
        const gid = String(p.groupId || '').trim();
        const lnk = p.linkedIdentity;
        const mergeKey = lnk
          ? `link:${lnk.qq}:${lnk.wechat}`
          : `${isWechatGroupId(gid) ? 'wechat' : 'qq'}:${uid}`;
        const existing = mergedByUid.get(mergeKey);
        if (!existing) {
          const entry = {
            ...p,
            mergedGroupIds: gid ? [gid] : [],
          };
          mergedByUid.set(mergeKey, entry);
          deduped.push(entry);
        } else {
          if (gid && !existing.mergedGroupIds.includes(gid)) {
            existing.mergedGroupIds.push(gid);
          }
          // 若存在 private 行，优先将代表作用域设为 private，同时补全最优昵称与连续天数
          if (isPrivateProfileGroupId(gid) && !isPrivateProfileGroupId(existing.groupId)) {
            const keepGroups = existing.mergedGroupIds;
            const prevNick = existing.nickname;
            const prevStreak = Number(existing.streakDays) || 0;
            const prevImprint = existing.activeImprint;
            Object.assign(existing, p);
            existing.mergedGroupIds = keepGroups;
            if ((!existing.nickname || existing.nickname === '私聊') && prevNick && prevNick !== '私聊') {
              existing.nickname = prevNick;
            }
            if (prevStreak > (Number(existing.streakDays) || 0)) {
              existing.streakDays = prevStreak;
            }
            if (!existing.activeImprint && prevImprint) {
              existing.activeImprint = prevImprint;
            }
          } else {
            if ((!existing.nickname || existing.nickname === '私聊') && p.nickname && p.nickname !== '私聊') {
              existing.nickname = p.nickname;
            }
            if ((Number(p.streakDays) || 0) > (Number(existing.streakDays) || 0)) {
              existing.streakDays = Number(p.streakDays) || 0;
            }
            if (!existing.activeImprint && p.activeImprint) {
              existing.activeImprint = p.activeImprint;
            }
          }
        }
      }
      allProfiles = deduped;
    }
    const stageCounts = {
      dislike: 0,
      normal: 0,
      familiar: 0,
      close: 0,
      intimate: 0,
      yearning: 0,
      locked: 0,
      total: allProfiles.length,
    };
    for (const p of allProfiles) {
      const k = p.affinityStage?.key || resolveAffectionStage(p.affinity).key;
      if (stageCounts[k] !== undefined) stageCounts[k] += 1;
      if (p.affinityLocked) stageCounts.locked += 1;
    }
    const q = String(query || '').trim().toLowerCase();
    const filtered = allProfiles.filter((p) => {
      if (lockedOnly && !p.affinityLocked) return false;
      if (stage && (p.affinityStage?.key || '') !== stage) return false;
      if (q) {
        const mergedIdsStr = Array.isArray(p.mergedGroupIds) ? p.mergedGroupIds.join(' ') : '';
        const hay = `${p.nickname || ''} ${p.dmNickname || ''} ${p.userId || ''} ${p.groupId || ''} ${mergedIdsStr} ${p.relation || ''} ${p.affinityNote || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return {
      ok: true,
      config: getAffectionConfig(),
      stages: AFFECTION_STAGES,
      stageCounts,
      profiles: filtered,
      recentLogs: listAffectionLogs({ groupId: cleanGid, limit: 40 }),
    };
  }

  return {
    syncUserAffectionRows,
    syncOwnerAffectionRows,
    mergeUserAffectionGroup,
    mergeOwnerAffectionNow,
    mergeAllUsersAffectionNow,
    insertAffectionLog,
    listAffectionLogs,
    setMemberAffection,
    applyAffectionDelta,
    getAffectionOverview,
  };
}
