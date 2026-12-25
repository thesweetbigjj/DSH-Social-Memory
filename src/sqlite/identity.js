/**
 * 主人身份识别、跨平台身份映射、好感配置与首批记忆锚点 (src/sqlite/identity.js)
 */
import {
  evaluateFirstEraProtection,
} from '../bm25-search.js';
import {
  normalizeAffectionConfig,
} from '../affection-system.js';
import {
  sanitizeDisplayName,
} from './utils.js';

export function createIdentityModule(ctx) {
  const { db, getOwnerQq, getOwnerWechatId, getIdentityLinks } = ctx;

  let lastFirstEraSyncedOwner = '';

  function resolveOwnerQq() {
    try {
      const raw = typeof getOwnerQq === 'function' ? getOwnerQq() : getOwnerQq;
      const clean = String(raw ?? '').trim().replace(/^qq:(?:private:)?/i, '').replace(/\D/g, '');
      return /^\d{5,15}$/.test(clean) ? clean : '';
    } catch {
      return '';
    }
  }

  function resolveOwnerWechatId() {
    try {
      const raw = typeof getOwnerWechatId === 'function' ? getOwnerWechatId() : getOwnerWechatId;
      const clean = String(raw ?? '').trim().replace(/^wechat:(?:private:)?/i, '').replace(/\D/g, '');
      return /^\d{5,24}$/.test(clean) ? clean : '';
    } catch {
      return '';
    }
  }

  function isNumericUserUid(uid) {
    const s = String(uid || '').trim();
    return /^\d+$/.test(s) && s !== '0';
  }

  function isWechatGroupId(gid) {
    return String(gid || '').trim().toLowerCase().startsWith('wechat:');
  }

  function isPrivateProfileGroupId(gid) {
    return gid === 'private' || gid === 'wechat:private';
  }

  function formatProfileScope(gid, uid) {
    if (gid === 'wechat:private') return `wechat:private:${uid}`;
    if (gid === 'private') return `private:${uid}`;
    if (isWechatGroupId(gid)) return `wechat:group:${String(gid).slice('wechat:'.length)}`;
    return `group:${gid}`;
  }

  function resolveActiveIdentityLinks() {
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const out = [];
    const usedQq = new Set();
    const usedWx = new Set();
    if (ownerQq && ownerWx) {
      out.push({ id: '__owner__', label: '主人', qq: ownerQq, wechat: ownerWx, isOwner: true });
      usedQq.add(ownerQq);
      usedWx.add(ownerWx);
    }
    let rawList = [];
    try {
      const v = typeof getIdentityLinks === 'function' ? getIdentityLinks() : getIdentityLinks;
      if (Array.isArray(v)) rawList = v;
    } catch {}
    for (const item of rawList) {
      if (!item || typeof item !== 'object' || item.enabled === false) continue;
      const qq = String(item.qq ?? '').trim().replace(/^qq:(?:private:)?/i, '').replace(/\D/g, '');
      const wx = String(item.wechatResolved ?? item.wechat ?? '').trim().replace(/^wechat:(?:private:)?/i, '').replace(/\D/g, '');
      if (!isNumericUserUid(qq) || !isNumericUserUid(wx)) continue;
      if (!item.isOwner && ((ownerQq && qq === ownerQq) || (ownerWx && wx === ownerWx))) continue;
      if (usedQq.has(qq) || usedWx.has(wx)) continue;
      usedQq.add(qq);
      usedWx.add(wx);
      out.push({
        id: String(item.id || `link_${qq}_${wx}`).slice(0, 64),
        label: sanitizeDisplayName(String(item.label || ''), 32),
        qq,
        wechat: wx,
        isOwner: Boolean(item.isOwner),
      });
    }
    return out;
  }

  function findIdentityLink(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    if (!isNumericUserUid(clean)) return null;
    const links = resolveActiveIdentityLinks();
    return links.find((l) => (isWechat ? l.wechat === clean : l.qq === clean)) || null;
  }

  function getIdentityCluster(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    const wcFlag = isWechat ? 1 : 0;
    if (!clean) return { members: [], link: null };
    const link = findIdentityLink(clean, isWechat);
    const members = [{ uid: clean, wcFlag }];
    if (link) {
      const peerUid = isWechat ? link.qq : link.wechat;
      const peerWcFlag = isWechat ? 0 : 1;
      if (peerUid && !(peerUid === clean && peerWcFlag === wcFlag)) {
        members.push({ uid: peerUid, wcFlag: peerWcFlag });
      }
    }
    return { members, link };
  }

  function buildClusterWhereSql(members, uidCol = 'user_id', gidCol = 'group_id') {
    if (!Array.isArray(members) || !members.length) return { sql: '1 = 0', args: [] };
    const clauses = [];
    const args = [];
    for (const m of members) {
      clauses.push(
        m.wcFlag === 1
          ? `(${uidCol} = ? AND LOWER(${gidCol}) LIKE 'wechat:%')`
          : `(${uidCol} = ? AND LOWER(${gidCol}) NOT LIKE 'wechat:%')`,
      );
      args.push(m.uid);
    }
    return { sql: clauses.length === 1 ? clauses[0] : `(${clauses.join(' OR ')})`, args };
  }

  function isMergedOwner(uid, isWechat = false) {
    if (ctx.affCfg.mergeOwnerAffection === false) return false;
    const clean = String(uid || '').trim();
    if (!clean) return false;
    if (isWechat) {
      const ownerWx = resolveOwnerWechatId();
      return Boolean(ownerWx && clean === ownerWx);
    }
    const ownerQq = resolveOwnerQq();
    return Boolean(ownerQq && clean === ownerQq);
  }

  function isMergedUser(uid, isWechat = false) {
    const clean = String(uid || '').trim();
    if (!isNumericUserUid(clean)) return false;
    if (ctx.affCfg.mergeAllUserAffection !== false) return true;
    if (isMergedOwner(clean, isWechat)) return true;
    return Boolean(findIdentityLink(clean, isWechat));
  }

  function getAffectionConfig() {
    return { ...ctx.affCfg };
  }

  function setAffectionConfig(nextCfg = {}) {
    ctx.affCfg = normalizeAffectionConfig(nextCfg, ctx.affCfg);
    return getAffectionConfig();
  }

  function isOwnerMemoryFact(scope, ownerUid, ownerQq, ownerWx = '') {
    const sc = String(scope || '').trim().toLowerCase();
    const cleanOwnerUid = String(ownerUid || '').trim();
    const isWcSc = sc.startsWith('wechat:');
    if (sc === 'desktop:pet' && (ownerQq || ownerWx)) return true;
    if (ownerQq) {
      if (!isWcSc && cleanOwnerUid === ownerQq) return true;
      if (sc === `private:${ownerQq}` || sc === `qq:private:${ownerQq}`) return true;
    }
    if (ownerWx) {
      if (isWcSc && cleanOwnerUid === ownerWx) return true;
      if (sc === `wechat:private:${ownerWx}`) return true;
    }
    return false;
  }

  /**
   * 单调锚定与主人（ownerQQ / ownerWechatId）的初遇时间戳（取历史已持久化锚点、raw_events 与 memory_facts 最早正整数时间），
   * 防止后期 L0 裁剪导致初遇基准向后漂移。
   */
  function resolveFirstOwnerAt(ownerQq = resolveOwnerQq(), candidateTs = 0) {
    if (ctx.closed) return 0;
    const cleanOwner = String(ownerQq || '').trim();
    const ownerWx = resolveOwnerWechatId();
    const anchorId = cleanOwner || (ownerWx ? `wx_${ownerWx}` : '');
    if (!anchorId) return 0;
    const metaKey = `first_owner_at:${anchorId}`;
    let best = 0;
    const consider = (ts) => {
      const n = Number(ts) || 0;
      if (n > 0 && (best === 0 || n < best)) best = n;
    };
    consider(candidateTs);
    let storedTs = 0;
    try {
      const metaRow = db.prepare(`SELECT meta_value FROM memory_kv_meta WHERE meta_key = ?`).get(metaKey);
      storedTs = Number(metaRow?.meta_value) || 0;
      consider(storedTs);
    } catch {}
    if (cleanOwner) {
      const privBare = `private:${cleanOwner}`;
      const privQq = `qq:private:${cleanOwner}`;
      try {
        const rawMin = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM raw_events
          WHERE created_at > 0 AND ((user_id = ? AND LOWER(scope) NOT LIKE 'wechat:%') OR scope = ? OR scope = ? OR LOWER(scope) = 'desktop:pet')
        `).get(cleanOwner, privBare, privQq);
        consider(rawMin?.min_ts);
      } catch {}
      try {
        const factMin = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM memory_facts
          WHERE created_at > 0 AND ((owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%') OR scope = ? OR scope = ? OR LOWER(scope) = 'desktop:pet')
        `).get(cleanOwner, privBare, privQq);
        consider(factMin?.min_ts);
      } catch {}
    }
    if (ownerWx) {
      const privWx = `wechat:private:${ownerWx}`;
      try {
        const rawMinWx = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM raw_events
          WHERE created_at > 0 AND ((user_id = ? AND LOWER(scope) LIKE 'wechat:%') OR scope = ?)
        `).get(ownerWx, privWx);
        consider(rawMinWx?.min_ts);
      } catch {}
      try {
        const factMinWx = db.prepare(`
          SELECT MIN(created_at) AS min_ts FROM memory_facts
          WHERE created_at > 0 AND ((owner_uid = ? AND LOWER(scope) LIKE 'wechat:%') OR scope = ?)
        `).get(ownerWx, privWx);
        consider(factMinWx?.min_ts);
      } catch {}
    }
    if (best > 0 && (storedTs <= 0 || best < storedTs)) {
      try {
        db.prepare(`
          INSERT INTO memory_kv_meta(meta_key, meta_value, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(meta_key) DO UPDATE SET
            meta_value = excluded.meta_value,
            updated_at = excluded.updated_at
        `).run(metaKey, String(best), Date.now());
      } catch {}
    }
    return best;
  }

  /**
   * 在 Sleep 阶段 2 衰减/清理前同步回填主人初遇 30 天内的历史事实（兼容升级前的存量库与乱序补写记录）。
   */
  function syncOwnerFirstEraFactsInTx() {
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const seedOwner = ownerQq || ownerWx;
    if (!seedOwner) return 0;
    const firstMeetAt = resolveFirstOwnerAt(ownerQq);
    if (firstMeetAt <= 0) return 0;
    const windowEnd = firstMeetAt + 30 * 24 * 60 * 60 * 1000;
    const windowStart = Math.max(1, firstMeetAt - 3600_000);
    const conds = ["LOWER(scope) = 'desktop:pet'"];
    const condArgs = [];
    if (ownerQq) {
      conds.push("(owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%')", 'scope = ?', 'scope = ?');
      condArgs.push(ownerQq, `private:${ownerQq}`, `qq:private:${ownerQq}`);
    }
    if (ownerWx) {
      conds.push("(owner_uid = ? AND LOWER(scope) LIKE 'wechat:%')", 'scope = ?');
      condArgs.push(ownerWx, `wechat:private:${ownerWx}`);
    }
    const rows = db.prepare(`
      SELECT id, fact_key, content, created_at
      FROM memory_facts
      WHERE COALESCE(first_era, 0) = 0
        AND created_at >= ? AND created_at < ?
        AND (${conds.join(' OR ')})
    `).all(windowStart, windowEnd, ...condArgs);
    if (!rows.length) return 0;
    const stmtSetFirstEra = db.prepare(`UPDATE memory_facts SET first_era = 1 WHERE id = ?`);
    let marked = 0;
    for (const r of rows) {
      const check = evaluateFirstEraProtection({
        ownerQq: seedOwner,
        firstMeetAt,
        createdAt: r.created_at,
        seed: `${r.fact_key || ''}|${r.content || ''}`,
      });
      if (check.protected) {
        stmtSetFirstEra.run(r.id);
        marked += 1;
      }
    }
    return marked;
  }

  function ensureOwnerFirstEraSynced() {
    if (ctx.closed) return;
    const ownerQq = resolveOwnerQq();
    const ownerWx = resolveOwnerWechatId();
    const syncKey = `${ownerQq}|${ownerWx}`;
    if ((!ownerQq && !ownerWx) || syncKey === lastFirstEraSyncedOwner) return;
    try {
      syncOwnerFirstEraFactsInTx();
      lastFirstEraSyncedOwner = syncKey;
    } catch {}
  }

  function expandQqCompatibleScopes(scope = '') {
    const sc = String(scope || '').trim();
    if (!sc) return [];
    if (/^wechat:/i.test(sc)) return [sc];
    const qqPrefixed = /^qq:(group|private):(\d{1,24})$/i.exec(sc);
    if (qqPrefixed) {
      const kind = qqPrefixed[1].toLowerCase();
      const id = qqPrefixed[2];
      return [`qq:${kind}:${id}`, `${kind}:${id}`];
    }
    const bare = /^(group|private):(\d{1,24})$/i.exec(sc);
    if (bare) {
      const kind = bare[1].toLowerCase();
      const id = bare[2];
      return [`${kind}:${id}`, `qq:${kind}:${id}`];
    }
    return [sc];
  }

  function validateHistoryScope(scope = '') {
    const sc = String(scope || '').trim();
    if (/^desktop:pet$/i.test(sc)) return 'desktop:pet';
    return /^(?:(?:qq|wechat):)?(group|private):\d{1,24}$/i.test(sc) ? sc : '';
  }

  function isPrivateMemoryScope(rawScope = '') {
    const s = String(rawScope || '').trim();
    return /^desktop:pet$/i.test(s) || /^(?:(?:qq|wechat):)?private:/i.test(s);
  }

  function buildOwnerInteropPlan(rawScope = '', isPrivate = false, cleanOwner = '', isWechatScope = false, ownerInterop = null) {
    const sc = String(rawScope || '').trim();
    const baseScopes = sc && sc !== 'global'
      ? [...expandQqCompatibleScopes(/^desktop:pet$/i.test(sc) ? 'desktop:pet' : sc), 'global']
      : ['global'];
    const hasInterop = Boolean(isPrivate && ownerInterop && typeof ownerInterop === 'object');
    if (!hasInterop) {
      const link = cleanOwner ? findIdentityLink(cleanOwner, isWechatScope) : null;
      const peerUid = link ? (isWechatScope ? link.qq : link.wechat) : '';
      const extraScopes = [];
      if (isPrivate && peerUid) {
        if (isWechatScope) extraScopes.push(`private:${peerUid}`, `qq:private:${peerUid}`);
        else extraScopes.push(`wechat:private:${peerUid}`);
        if (link?.isOwner) extraScopes.push('desktop:pet');
      }
      const uniqScopes = [...new Set([...baseScopes, ...extraScopes])];
      const clusterMembers = cleanOwner
        ? [
            { uid: cleanOwner, wcFlag: isWechatScope ? 1 : 0 },
            ...(peerUid ? [{ uid: peerUid, wcFlag: isWechatScope ? 0 : 1 }] : []),
          ]
        : [];
      const shouldCrossOwner = Boolean(cleanOwner && (isPrivate || peerUid));
      const cwFts = shouldCrossOwner ? buildClusterWhereSql(clusterMembers, 'f.owner_uid', 'f.scope') : null;
      const cwPlain = shouldCrossOwner ? buildClusterWhereSql(clusterMembers, 'owner_uid', 'scope') : null;
      // 非本人私聊作用域仅允许跨取非私聊公开事实（本人双端私聊作用域已包含在 uniqScopes 内，杜绝跨他人私聊串味）
      const nonPrivGuardF = "(f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
      const nonPrivGuardP = "(scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
      return {
        scopes: uniqScopes,
        crossScopeOwnerFts: cwFts ? ` OR (${cwFts.sql} AND ${nonPrivGuardF})` : '',
        crossScopeOwnerPlain: cwPlain ? ` OR (${cwPlain.sql} AND ${nonPrivGuardP})` : '',
        crossOwnerArgs: cwFts ? cwFts.args : [],
        ownerClusterUids: [cleanOwner, peerUid].filter(Boolean),
      };
    }
    const iQq = String(ownerInterop.ownerQq ?? ownerInterop.ownerQQ ?? resolveOwnerQq()).trim();
    const iWx = String(ownerInterop.ownerWechatId ?? resolveOwnerWechatId()).trim().replace(/^wechat:private:/i, '');
    const extraScopes = ['desktop:pet'];
    if (/^\d{1,24}$/.test(iQq)) extraScopes.push(`private:${iQq}`, `qq:private:${iQq}`);
    if (/^\d{1,24}$/.test(iWx)) extraScopes.push(`wechat:private:${iWx}`);
    const uniqScopes = [...new Set([...baseScopes, ...extraScopes])];
    const ftsParts = [];
    const plainParts = [];
    const args = [];
    const nonPrivOrOwnerF = (ownPrivCond) => `(${ownPrivCond} OR (f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%'))`;
    const nonPrivOrOwnerP = (ownPrivCond) => `(${ownPrivCond} OR (scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%'))`;
    if (iQq) {
      ftsParts.push(`(f.owner_uid = ? AND LOWER(f.scope) NOT LIKE 'wechat:%' AND ${nonPrivOrOwnerF("f.scope = 'private:' || ? OR LOWER(f.scope) = 'qq:private:' || ? OR LOWER(f.scope) = 'desktop:pet'")})`);
      plainParts.push(`(owner_uid = ? AND LOWER(scope) NOT LIKE 'wechat:%' AND ${nonPrivOrOwnerP("scope = 'private:' || ? OR LOWER(scope) = 'qq:private:' || ? OR LOWER(scope) = 'desktop:pet'")})`);
      args.push(iQq, iQq, iQq);
    }
    if (iWx) {
      ftsParts.push(`(f.owner_uid = ? AND (LOWER(f.scope) LIKE 'wechat:%' OR LOWER(f.scope) = 'desktop:pet') AND ${nonPrivOrOwnerF("LOWER(f.scope) = 'wechat:private:' || ? OR LOWER(f.scope) = 'desktop:pet'")})`);
      plainParts.push(`(owner_uid = ? AND (LOWER(scope) LIKE 'wechat:%' OR LOWER(scope) = 'desktop:pet') AND ${nonPrivOrOwnerP("LOWER(scope) = 'wechat:private:' || ? OR LOWER(scope) = 'desktop:pet'")})`);
      args.push(iWx, iWx);
    }
    if (!iQq && !iWx && cleanOwner) {
      const wcFlag = isWechatScope ? 1 : 0;
      ftsParts.push("(f.owner_uid = ? AND ((? = 1 AND LOWER(f.scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(f.scope) NOT LIKE 'wechat:%')))");
      plainParts.push("(owner_uid = ? AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%')))");
      args.push(cleanOwner, wcFlag, wcFlag);
    }
    return {
      scopes: uniqScopes,
      crossScopeOwnerFts: ftsParts.length ? ` OR ${ftsParts.join(' OR ')}` : '',
      crossScopeOwnerPlain: plainParts.length ? ` OR ${plainParts.join(' OR ')}` : '',
      crossOwnerArgs: args,
      ownerClusterUids: [iQq, iWx, cleanOwner].filter(Boolean),
    };
  }

  return {
    resolveOwnerQq,
    resolveOwnerWechatId,
    isNumericUserUid,
    isWechatGroupId,
    isPrivateProfileGroupId,
    formatProfileScope,
    resolveActiveIdentityLinks,
    findIdentityLink,
    getIdentityCluster,
    buildClusterWhereSql,
    isMergedOwner,
    isMergedUser,
    getAffectionConfig,
    setAffectionConfig,
    isOwnerMemoryFact,
    resolveFirstOwnerAt,
    syncOwnerFirstEraFactsInTx,
    ensureOwnerFirstEraSynced,
    expandQqCompatibleScopes,
    validateHistoryScope,
    isPrivateMemoryScope,
    buildOwnerInteropPlan,
  };
}
