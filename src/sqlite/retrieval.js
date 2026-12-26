/**
 * 混合召回（FTS5 + BM25 + 向量 RRF/MMR）与上下文提示词注入 (src/sqlite/retrieval.js)
 */
import {
  computeJaccardSimilarity,
  computeMemoryClarity,
  computeMemoryDecayFactor,
  formatFactByClarity,
  fuseRrfAndMmr,
  hasNegationCue,
  isShortTermStateFact,
  passesMemoryQueryGate,
  rankByBm25,
  stemEnglishWord,
  tokenizeDetailed,
  tokenizeMultilingual,
} from '../bm25-search.js';
import {
  formatMultiDimAffectionPrompt,
  roundAffectionScore,
  roundDimensionScore,
} from '../affection-system.js';
import {
  DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C,
  DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C,
  sanitizeDisplayName,
  safeParseJsonArray,
  safeParseJsonObj,
} from './utils.js';

export function createRetrievalModule(ctx) {
  const { db } = ctx;
  const { recentEmbedQueryCache, pendingQueries, factVectors, profileHints } = ctx.caches;
  const resolveOwnerQq = (...args) => ctx.api.resolveOwnerQq(...args);
  const findIdentityLink = (...args) => ctx.api.findIdentityLink(...args);
  const getIdentityCluster = (...args) => ctx.api.getIdentityCluster(...args);
  const buildClusterWhereSql = (...args) => ctx.api.buildClusterWhereSql(...args);
  const ensureOwnerFirstEraSynced = (...args) => ctx.api.ensureOwnerFirstEraSynced(...args);
  const isPrivateMemoryScope = (...args) => ctx.api.isPrivateMemoryScope(...args);
  const buildOwnerInteropPlan = (...args) => ctx.api.buildOwnerInteropPlan(...args);
  const upsertFactEmbedding = (...args) => ctx.api.upsertFactEmbedding(...args);

  const RECENT_EMBED_QUERY_CACHE_MAX = 64;
  const RECENT_EMBED_QUERY_TTL_MS = 5 * 60_000;
  const embedIds = new WeakMap();
  let nextEmbedId = 0;
  const readVersion = db.prepare('PRAGMA data_version');
  const readVectors = db.prepare(`
    SELECT fact_id, vector_json FROM memory_embeddings
    WHERE fact_id IN (SELECT value FROM json_each(?))
  `);
  const readMatchedFacts = db.prepare(`
    SELECT f.* FROM json_each(?) ids JOIN memory_facts f ON f.id = ids.value
    ORDER BY ids.key
  `);
  const readVerbatimEvents = db.prepare(`
    SELECT e.* FROM json_each(?) ids JOIN raw_events e ON e.id = ids.value
    ORDER BY ids.key
  `);
  let vectorVersion;
  const factDocKeys = new Map();
  function getFactDocKey(row) {
    const id = Number(row?.id);
    if (!Number.isFinite(id) || id <= 0) return null;
    let key = factDocKeys.get(id);
    if (key) {
      factDocKeys.delete(id);
      factDocKeys.set(id, key);
      return key;
    }
    key = { id };
    factDocKeys.set(id, key);
    if (factDocKeys.size > 4096) factDocKeys.delete(factDocKeys.keys().next().value);
    return key;
  }

  const CHANGE_HISTORY_QUERY_RE = /(?:变更|演变|历次|几次变化|完整历史|变动过程|历史变化|所有变更|全部变更|经历过哪些变化|如何演变)/;
  const LATEST_STATE_QUERY_RE = /(?:目前|现在|当前|最新|最终|现值|现行|如今|眼下)(?:的|是|为|状态|配置|值|处于)?/;
  const QUERY_SEQ_CUTOFF_RE = /(?:(?:截至|截止|到|在)第\s*(\d+)\s*(?:次提交|次更新|次修改|次|章|轮|步|版|回)|第\s*(\d+)\s*(?:次提交|次更新|次修改|次|章|轮|步|版|回)(?:时|之前|为止|结束时|这个时间点))/;
  const ORDER_RECONSTRUCT_QUERY_RE = /(?:\boriginal\s+reading\s+order\b|\breading\s+order\b|\bordered\s+sequence\b|\breconstruct\b.{0,48}\border\b|\bsection\s+order\b|按原文顺序|按章节顺序|按阅读顺序|按时间顺序|时间线顺序)/i;
  const BRIDGE_ALIAS_RE = /(?:对应(?:后端组件|组件|模块|服务|系统|实体|算法|参数)?|实为|又称|别名(?:为|是)?|代号(?:为|是)?|本名(?:叫|是)?|原名|简称|叫做?|名为|指向|映射(?:到|为)|即)\s*[「『“"'`]?([A-Za-z][A-Za-z0-9_.\-]{2,32}|[\u4e00-\u9fff]{2,8})[」』”"'`]?/g;
  const BRIDGE_QUOTED_RE = /[「『“]([\u4e00-\u9fffA-Za-z0-9_.\-]{2,24})[」』”]/g;
  const BRIDGE_IDENT_RE = /\b([A-Z][a-z]+[A-Z][A-Za-z0-9_]*|[a-z][a-z0-9]*_[a-z0-9_]+)\b/g;

  function parseQuerySeqCutoff(q) {
    const raw = String(q || '');
    const isChangeHistory = CHANGE_HISTORY_QUERY_RE.test(raw);
    const m = QUERY_SEQ_CUTOFF_RE.exec(raw);
    const n = m ? Number(m[1] || m[2]) : NaN;
    const cutoffSeq = Number.isFinite(n) && n > 0 ? n : null;
    const isLatestState = !isChangeHistory && cutoffSeq == null && LATEST_STATE_QUERY_RE.test(raw);
    return { cutoffSeq, isChangeHistory, isLatestState };
  }

  /**
   * 通用长文档自然阅读顺序键提取（零题库硬编码）：
   * 仅基于通用章节号（Section 2.1 / §3 / 第2章 / 3.2 Method）、通用学术/文档结构序（Abstract→Intro→Method→Experiments→Conclusion→Appendix）
   * 以及显式序次（seq:N / #N）计算可比较的自然阅读顺序键。无法判断顺序时返回 null。
   */
  const GENERIC_SECTION_STAGE_RULES = [
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:abstract|摘要)\b/i, 0.1],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:1\.?\s*)?(?:introduction|引言|概述|背景)\b/i, 1.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:2\.?\s*)?(?:related\s+work|background|preliminar|相关工作)\b/i, 2.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:3\.?\s*)?(?:method|methodology|approach|framework|architecture|design|system|model|方法|架构|设计)\b/i, 3.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:4\.?\s*)?(?:experiment|evaluation|setup|benchmark|results?|empirical|实验|评测|结果)\b/i, 4.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:5\.?\s*)?(?:ablation|analysis|discussion|case\s+stud|讨论|分析|消融)\b/i, 5.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:6\.?\s*)?(?:limitations?|broader\s+impact|ethics|局限)\b/i, 6.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:7\.?\s*)?(?:conclusion|concluding|summary|future\s+work|结论|总结)\b/i, 7.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:references|bibliography|参考文献)\b/i, 8.0],
    [/^\s*(?:\[[^\]]+\]\s*)?(?:#+\s*)?(?:appendix|supplementary|附录)\b/i, 9.0],
  ];

  function extractDocOrderKey(row) {
    if (!row) return null;
    const rawContent = String(row.content || '');
    // 跳过可选的一行来源信封前缀如 [Paper: ...] 并解包 [Section: ...] 标题行
    const body = rawContent
      .replace(/^\[[^\]\n]{1,120}\]\s*\n+/, '')
      .replace(/^\[Section:\s*([^\]\n]+)\]/i, '$1');
    const head = body.slice(0, 260);
    // 1. 显式编号章节：Section 2.3 / §3.1 / Chapter 4 / 第 3 章 / 2.1 Something
    let m = /(?:^|\n)\s*(?:#+\s*)?(?:section|sec\.?|chapter|part|§)\s*(\d{1,2})(?:\.(\d{1,2}))?(?:\.(\d{1,2}))?/i.exec(head);
    if (m) {
      return Number(m[1]) * 10000 + (Number(m[2]) || 0) * 100 + (Number(m[3]) || 0);
    }
    m = /(?:^|\n)\s*(?:#+\s*)?第\s*(\d{1,2})\s*[章节部分节](?:\s*[.．第]?\s*(\d{1,2}))?/.exec(head);
    if (m) {
      return Number(m[1]) * 10000 + (Number(m[2]) || 0) * 100;
    }
    m = /(?:^|\n)\s*(?:#+\s*)?(\d{1,2})(?:\.(\d{1,2}))?(?:\.(\d{1,2}))?\.?\s+[A-Z\u4e00-\u9fff][^\n]{2,60}/.exec(head);
    if (m && Number(m[1]) >= 1 && Number(m[1]) <= 20) {
      return Number(m[1]) * 10000 + (Number(m[2]) || 0) * 100 + (Number(m[3]) || 0);
    }
    // 2. 通用文档经典章节名顺序（Abstract -> Introduction -> ... -> Conclusion -> Appendix）
    const firstLines = head.split(/\r?\n/).slice(0, 3);
    for (const ln of firstLines) {
      for (const [re, ord] of GENERIC_SECTION_STAGE_RULES) {
        if (re.test(ln)) return Math.round(ord * 10000);
      }
    }
    // 3. 显式附录编号 Appendix A / B / C
    m = /(?:^|\n)\s*(?:#+\s*)?(?:appendix)\s+([A-Z])(?:\.(\d{1,2}))?/i.exec(head);
    if (m) {
      return 90000 + (m[1].toUpperCase().charCodeAt(0) - 64) * 100 + (Number(m[2]) || 0);
    }
    // 4. 显式 seq 序次兜底
    const rowSeq = extractRowSeq(row);
    if (rowSeq != null) return rowSeq;
    return null;
  }

  function maybeApplyDocOrder(rows, q, preserveDocOrder) {
    if (!Array.isArray(rows) || rows.length < 2) return rows;
    const enabled = preserveDocOrder === true
      || (preserveDocOrder === 'auto' && ORDER_RECONSTRUCT_QUERY_RE.test(String(q || '')));
    if (!enabled) return rows;
    const keyed = rows.map((row, idx) => ({ row, idx, orderKey: extractDocOrderKey(row) }));
    const withKeyCount = keyed.filter((x) => x.orderKey != null).length;
    if (withKeyCount < 2) return rows;
    keyed.sort((a, b) => {
      if (a.orderKey != null && b.orderKey != null && a.orderKey !== b.orderKey) {
        return a.orderKey - b.orderKey;
      }
      return a.idx - b.idx;
    });
    return keyed.map((x) => x.row);
  }

  function extractRowSeq(row) {
    if (!row) return null;
    const ed = String(row.event_date || '').trim();
    let m = /^seq:(\d+)$/i.exec(ed);
    if (m) return Number(m[1]);
    const fk = String(row.fact_key || '').trim();
    m = /(?:#|^seq:)(\d+)$/i.exec(fk);
    if (m) return Number(m[1]);
    const c = String(row.content || '');
    m = /\[(?:提交\s*#|seq=)(\d+)\]/i.exec(c) || /^第\s*(\d+)\s*(?:次提交|章|轮|版|回)/.exec(c);
    return m ? Number(m[1]) : null;
  }

  function extractBridgeEntities(q, seedRows, scopes) {
    const lowQ = String(q || '').toLowerCase();
    const out = [];
    const seen = new Set();
    const addBridge = (raw) => {
      const s = String(raw || '').trim();
      if (!s || s.length < 2 || s.length > 32) return;
      const low = s.toLowerCase();
      if (seen.has(low) || lowQ.includes(low)) return;
      if (/^(?:以上|以下|目前|现在|当前|说明|内容|结果|参数|配置|记录|情况|问题|方案|策略|系统|模块|组件|默认|其中|我们|他们|你们)$/.test(s)) return;
      seen.add(low);
      out.push(s);
    };
    for (const row of (seedRows || []).slice(0, 3)) {
      const txt = String(row?.content || '');
      if (!txt) continue;
      for (const re of [BRIDGE_ALIAS_RE, BRIDGE_IDENT_RE, BRIDGE_QUOTED_RE]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(txt)) !== null) {
          addBridge(m[1]);
          if (out.length >= 6) break;
        }
      }
    }
    // 同步查 memory_relations 图表（把社交关系表接入 2-hop 联想）
    if (out.length < 4 && Array.isArray(scopes) && scopes.length > 0) {
      try {
        const ph = scopes.map(() => '?').join(', ');
        const rels = db.prepare(`
          SELECT target_name, relation, note FROM memory_relations
          WHERE scope IN (${ph}) ORDER BY updated_at DESC LIMIT 20
        `).all(...scopes);
        for (const r of rels) {
          const tn = String(r.target_name || '').trim();
          const nt = String(r.note || '').trim();
          if (tn && lowQ.includes(tn.toLowerCase()) && nt) {
            const ntDetail = tokenizeDetailed(nt);
            for (const w of ntDetail.wordTokens) {
              if (w.length >= 2) { addBridge(w); break; }
            }
          } else if (nt && tn) {
            const qWords = [...tokenizeDetailed(q).wordTokens].filter((w) => w.length >= 2);
            if (qWords.some((w) => nt.toLowerCase().includes(w))) addBridge(tn);
          }
        }
      } catch {}
    }
    return out.slice(0, 3);
  }

  /**
   * 无损原话指针回读（openVerbatim）：
   * 按精确 factIds / eventIds 返回零截断原始文本与溯源元数据（对应长文档与对话原话无损查证）。
   */
  function openVerbatim({ factIds = [], eventIds = [] } = {}) {
    if (ctx.closed) return { ok: false, facts: [], events: [] };
    const fIds = [...new Set((Array.isArray(factIds) ? factIds : [factIds]).map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    const eIds = [...new Set((Array.isArray(eventIds) ? eventIds : [eventIds]).map((x) => Number(x)).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 50);
    const facts = fIds.length ? readMatchedFacts.all(JSON.stringify(fIds)).map((r) => ({
      ptr: `fact:${r.id}`,
      id: r.id,
      scope: r.scope,
      kind: r.kind,
      category: r.category,
      factKey: r.fact_key || '',
      eventDate: r.event_date || '',
      importance: Number(r.importance) || 3,
      createdAt: Number(r.created_at) || 0,
      updatedAt: Number(r.updated_at) || 0,
      content: r.content,
    })) : [];
    const events = eIds.length ? readVerbatimEvents.all(JSON.stringify(eIds)).map((e) => ({
      ptr: `event:${e.id}`,
      id: e.id,
      scope: e.scope,
      userId: e.user_id || '',
      nickname: e.nickname || '',
      isSelf: Boolean(e.is_self),
      ts: Number(e.ts) || 0,
      text: e.text,
    })) : [];
    return { ok: true, facts, events };
  }

  function normalizedVector(raw) {
    if (!Array.isArray(raw) || !raw.length) return null;
    const values = Float32Array.from(raw, x => Number(x) || 0);
    let sum = 0;
    for (let i = 0; i < values.length; i++) sum += values[i] * values[i];
    const norm = Math.sqrt(sum);
    if (!Number.isFinite(norm) || !norm) return null;
    for (let i = 0; i < values.length; i++) values[i] /= norm;
    return values;
  }

  function loadFactVectors(rows, timing) {
    // Our only writer, upsertFactEmbedding, evicts by ID. A commit from another
    // connection invalidates even a replacement with the same ID, model and time.
    const version = readVersion.get().data_version;
    if (version !== vectorVersion) {
      factVectors.clear();
      vectorVersion = version;
    }
    const vectors = new Map();
    const missing = [];
    for (const { id } of rows) {
      const hit = factVectors.get(id);
      if (hit) {
        factVectors.delete(id);
        factVectors.set(id, hit);
        vectors.set(id, hit);
      } else {
        missing.push(id);
      }
    }
    if (timing) {
      timing.vectorHits = vectors.size;
      timing.vectorReads = missing.length;
    }
    if (missing.length) {
      for (const { fact_id: id, vector_json: raw } of readVectors.all(JSON.stringify(missing))) {
        let vector;
        try { vector = normalizedVector(JSON.parse(raw)); } catch { continue; }
        if (!vector) continue;
        const hit = { raw, vector };
        vectors.set(id, hit);
        if (raw.length <= 131072) {
          factVectors.set(id, hit);
          if (factVectors.size > 4096) factVectors.delete(factVectors.keys().next().value);
        }
      }
    }
    return vectors;
  }

  function scoreFact(vector, query) {
    if (query.length !== vector?.length) return 0;
    let dot = 0;
    for (let i = 0; i < query.length; i++) dot += query[i] * vector[i];
    return dot;
  }

  function requestEmbedding(key, q, embedFn) {
    const previous = pendingQueries.get(key);
    if (previous && Date.now() - previous.at < 15000) return previous.task;
    const pending = Promise.withResolvers();
    const task = pending.promise.then(vec => {
      if (ctx.closed || !Array.isArray(vec) || !vec.length) return null;
      if (pendingQueries.get(key)?.task === task) rememberQueryEmbedding(key, vec);
      return vec;
    }).finally(() => {
      if (pendingQueries.get(key)?.task === task) pendingQueries.delete(key);
    });
    pendingQueries.set(key, { task, at: Date.now() });
    if (pendingQueries.size > RECENT_EMBED_QUERY_CACHE_MAX) pendingQueries.delete(pendingQueries.keys().next().value);
    // 先登记共享任务再启动请求，同步异常与异步失败都降级为文本召回。
    try { pending.resolve(embedFn(q)); } catch (err) { pending.reject(err); }
    return task;
  }

  function getCachedQueryEmbedding(queryKey, nowMs = Date.now()) {
    const hit = recentEmbedQueryCache.get(queryKey);
    if (!hit) return null;
    if (nowMs - hit.at > RECENT_EMBED_QUERY_TTL_MS) {
      recentEmbedQueryCache.delete(queryKey);
      return null;
    }
    recentEmbedQueryCache.delete(queryKey);
    recentEmbedQueryCache.set(queryKey, hit);
    return hit.vec;
  }

  function rememberQueryEmbedding(queryKey, vec) {
    if (!queryKey || !Array.isArray(vec) || vec.length === 0) return;
    if (recentEmbedQueryCache.has(queryKey)) recentEmbedQueryCache.delete(queryKey);
    while (recentEmbedQueryCache.size >= RECENT_EMBED_QUERY_CACHE_MAX) {
      const oldestKey = recentEmbedQueryCache.keys().next().value;
      if (oldestKey === undefined) break;
      recentEmbedQueryCache.delete(oldestKey);
    }
    recentEmbedQueryCache.set(queryKey, { vec, at: Date.now() });
  }

  function recall({
    scope = '',
    query = '',
    limit = 6,
    includeDm = false,
    includeNoInject = false,
    ownerUid = '',
    ownerInterop = null,
    minEvidenceC = undefined,
    nowMs = Date.now(),
    enableTwoHop = true,
    cragMode = 'strict',
    preserveDocOrder = 'auto',
    _cragMeta = null,
    _skipMmr = false,
    _bm25ScoreMap = null,
  } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(20, Math.max(1, Number(limit) || 6));
    const q = String(query ?? '').trim();
    const isPrivate = isPrivateMemoryScope(scope);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWechatScope = /^wechat:/i.test(String(scope || ''));
    const interopPlan = buildOwnerInteropPlan(scope, isPrivate, cleanOwner, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const visClause = allowDm ? '1 = 1' : "(COALESCE(f.visibility, 'public') <> 'dm' AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
    const visClausePlain = allowDm ? '1 = 1' : "(COALESCE(visibility, 'public') <> 'dm' AND scope NOT LIKE 'private:%' AND scope NOT LIKE '%:private:%' AND LOWER(scope) <> 'desktop:pet')";
    const noInjectClauseF = includeNoInject ? '1 = 1' : 'COALESCE(f.no_inject, 0) = 0';
    const noInjectClausePlain = includeNoInject ? '1 = 1' : 'COALESCE(no_inject, 0) = 0';
    const crossScopeOwnerFts = interopPlan.crossScopeOwnerFts;
    const crossScopeOwnerPlain = interopPlan.crossScopeOwnerPlain;
    const crossOwnerArgs = interopPlan.crossOwnerArgs;

    const clusterOwnerUids = (!isPrivate && cleanOwner)
      ? [...new Set((interopPlan.ownerClusterUids?.length ? interopPlan.ownerClusterUids : [cleanOwner]).filter(Boolean))]
      : [];
    const recentOwnerFilter = clusterOwnerUids.length
      ? `AND (COALESCE(owner_uid, '') = '' OR owner_uid IN (${clusterOwnerUids.map(() => '?').join(', ')}))`
      : '';
    const recentOwnerArgs = clusterOwnerUids;

    function rankedRows({ pinned = false, take = 60 } = {}) {
      const order = pinned ? 'updated_at DESC' : 'importance DESC, updated_at DESC';
      const filter = `archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
        ${pinned ? 'AND importance >= 5' : ''}
        ${recentOwnerFilter}`;
      // 跨会话 owner 和当前 scope 可能重叠，保留单次 OR 查询去重。
      if (crossScopeOwnerPlain) {
        return db.prepare(`SELECT * FROM memory_facts WHERE ${filter}
          AND (scope IN (${placeholders})${crossScopeOwnerPlain})
          ORDER BY ${order} LIMIT ?`).all(...recentOwnerArgs, ...scopes, ...crossOwnerArgs, take);
      }
      // scopes 已去重。逐个按索引读并归并，达到上限即可停止。同分同时间沿用原可见性索引顺序。
      const index = pinned ? 'idx_facts_recall_pinned' : 'idx_facts_recall_rank';
      const select = `SELECT * FROM memory_facts INDEXED BY ${index} WHERE scope = ? AND ${filter}`;
      const sql = scopes.map(() => select).join(' UNION ALL ');
      return db.prepare(`${sql} ORDER BY ${order}, scope, visibility, owner_uid, id LIMIT ?`)
        .all(...scopes.flatMap(sc => [sc, ...recentOwnerArgs]), take);
    }

    if (q && !includeNoInject && !passesMemoryQueryGate(q)) {
      return rankedRows({ pinned: true, take: lim });
    }

    // 显式时点/序次截断解析（提前解析，供 FTS5 候选配额与历史序次截断复用）
    const { cutoffSeq, isChangeHistory, isLatestState } = q
      ? parseQuerySeqCutoff(q)
      : { cutoffSeq: null, isChangeHistory: false, isLatestState: false };
    const queryHasNeg = q ? hasNegationCue(q) : false;

    const pool = new Map();
    if (q) {
      // 词元优先级重排：精确符号/专有锚点 > 真实多字词（含英文词干）> 滑动二元组，杜绝废 bigram 挤掉尾部核心关键词
      const qDetail = tokenizeDetailed(q);
      const priorityOrdered = [];
      const seenTok = new Set();
      const pushTok = (t) => {
        if (!t || t.length < 2 || seenTok.has(t)) return;
        seenTok.add(t);
        priorityOrdered.push(t);
      };
      for (const t of qDetail.symbolTokens) pushTok(t);
      for (const t of qDetail.anchorTokens) {
        pushTok(t);
        const st = stemEnglishWord(t);
        if (st) pushTok(st);
      }
      for (const t of [...qDetail.wordTokens].sort((a, b) => b.length - a.length)) {
        pushTok(t);
        const st = stemEnglishWord(t);
        if (st) pushTok(st);
      }
      for (const t of qDetail.bigramTokens) pushTok(t);

      const tokens = priorityOrdered.slice(0, 18);
      const segOrLimit = isChangeHistory ? 180 : 140;
      const ftsOrLimit = isChangeHistory ? 150 : 120;
      if (tokens.length > 0) {
        const quotedTokens = tokens.map((t) => `"${t.replace(/"/g, '')}"`);
        const orExpr = quotedTokens.join(' OR ');
        // AND 仅取前 2~3 个最高区分度词元，避免长句 6 词全 AND 永远 0 命中
        const andSlice = quotedTokens.slice(0, Math.min(3, quotedTokens.length));
        if (andSlice.length >= 2) {
          const andExpr = andSlice.join(' AND ');
          try {
            const segAndRows = db.prepare(`
              SELECT f.* FROM memory_facts f
              JOIN memory_facts_seg_fts seg ON f.id = seg.rowid
              WHERE memory_facts_seg_fts MATCH ? AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
                AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
              ORDER BY bm25(memory_facts_seg_fts) ASC
              LIMIT 80
            `).all(andExpr, ...scopes, ...crossOwnerArgs);
            for (const r of segAndRows) pool.set(r.id, r);
          } catch {}
        }
        try {
          const segOrRows = db.prepare(`
            SELECT f.* FROM memory_facts f
            JOIN memory_facts_seg_fts seg ON f.id = seg.rowid
            WHERE memory_facts_seg_fts MATCH ? AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            ORDER BY bm25(memory_facts_seg_fts) ASC
            LIMIT ?
          `).all(orExpr, ...scopes, ...crossOwnerArgs, segOrLimit);
          for (const r of segOrRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}
        try {
          const ftsRows = db.prepare(`
            SELECT f.* FROM memory_facts f
            JOIN memory_facts_fts fts ON f.id = fts.rowid
            WHERE memory_facts_fts MATCH ? AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            ORDER BY bm25(memory_facts_fts) ASC
            LIMIT ?
          `).all(orExpr, ...scopes, ...crossOwnerArgs, ftsOrLimit);
          for (const r of ftsRows) {
            if (!pool.has(r.id)) pool.set(r.id, r);
          }
        } catch {}

        // 仅当 FTS5 三路召回候选不足或查询含特殊符号锚点（如 v2.6.1/A_B/3002）时才走全表 LIKE 回退，
        // 避免在 2000+ 长文档池上每次多扫 20 路 LIKE 拖慢 P95 延迟 4~8 倍。
        const needLikeFallback = pool.size < Math.max(24, lim * 3) || qDetail.symbolTokens.size > 0;
        if (needLikeFallback) {
          const likeTokens = tokens.slice(0, 10).map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
          const likeOrSql = likeTokens.map(() => "(content LIKE ? ESCAPE '\\' OR fact_key LIKE ? ESCAPE '\\')").join(' OR ');
          const likePairArgs = [];
          for (const lt of likeTokens) likePairArgs.push(lt, lt);
          try {
            const likeRows = db.prepare(`
              SELECT * FROM memory_facts
              WHERE archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
                AND (scope IN (${placeholders})${crossScopeOwnerPlain})
                AND (${likeOrSql})
              ORDER BY importance DESC, updated_at DESC
              LIMIT 80
            `).all(...scopes, ...crossOwnerArgs, ...likePairArgs);
            for (const r of likeRows) {
              if (!pool.has(r.id)) pool.set(r.id, r);
            }
          } catch {}
        }
      }
    }

    // 补充近期与 ★5 置顶候选进评分池（使 BM25 文档频率统计完整；但有具体 query 时不再用无证据命中硬凑槽位）
    const recentRows = rankedRows();
    for (const r of recentRows) {
      if (!pool.has(r.id)) pool.set(r.id, r);
    }

    // 显式时点/序次截断：拉取精确目标 seq 行入池，并在非变更链查询下剔除晚于 cutoffSeq 的未来状态
    if (cutoffSeq != null) {
      try {
        const seqKeyPat = `%#${cutoffSeq}`;
        const seqDateEq = `seq:${cutoffSeq}`;
        const exactSeqRows = db.prepare(`
          SELECT * FROM memory_facts
          WHERE archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
            AND (scope IN (${placeholders})${crossScopeOwnerPlain})
            AND (event_date = ? OR fact_key LIKE ?)
          LIMIT 20
        `).all(...scopes, ...crossOwnerArgs, seqDateEq, seqKeyPat);
        for (const r of exactSeqRows) {
          if (!pool.has(r.id)) pool.set(r.id, r);
        }
      } catch {}
    }

    const allCandidates = [...pool.values()].filter((r) => {
      if (cutoffSeq == null || isChangeHistory) return true;
      const rSeq = extractRowSeq(r);
      return rSeq == null || rSeq <= cutoffSeq;
    });
    if (!allCandidates.length) return [];

    const evalNow = Number(nowMs) || Date.now();
    const factDecay = (row) => computeMemoryDecayFactor(
      Number(row.updated_at) || Number(row.created_at) || 0,
      evalNow,
      { isTransient: isShortTermStateFact(row.content), importance: Number(row.importance) || 3 },
    );
    const aliveCandidates = allCandidates.filter((r) => factDecay(r) > 0);
    if (!aliveCandidates.length) return [];

    // 无 query（如全局列表/概览拉取）：维持重要度 + 时间 + MMR 多样性排序
    if (!q) {
      const recencyRanked = [...aliveCandidates].sort(
        (a, b) => (Number(b.importance) - Number(a.importance))
          || ((Number(b.updated_at) || Number(b.created_at) || 0) - (Number(a.updated_at) || Number(a.created_at) || 0)),
      );
      return fuseRrfAndMmr(
        [{ items: recencyRanked, weight: 1.0 }],
        {
          limit: lim,
          getId: (r) => r.id,
          getText: (r) => r.content,
          getDecay: factDecay,
        },
      );
    }

    // 2. 猫的记忆「证据门槛只卡 C」+ CRAG-lite 实体共现拒答
    const effMinC = Number.isFinite(Number(minEvidenceC))
      ? Math.max(0, Number(minEvidenceC))
      : (includeNoInject ? DEFAULT_EXPLICIT_LOOKUP_MIN_EVIDENCE_C : DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C);
    const cragMeta = (_cragMeta && typeof _cragMeta === 'object') ? _cragMeta : {};
    const bm25Ranked = rankByBm25(aliveCandidates, q, {
      getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.content}`,
      getDocumentKey: getFactDocKey,
      minScore: 0.05,
      minEvidenceC: effMinC,
      cragMeta,
      cragMode,
    });
    const bm25Hits = bm25Ranked.map((x) => x.item);
    if (_bm25ScoreMap instanceof Map) {
      for (const x of bm25Ranked) _bm25ScoreMap.set(x.item.id, x.score);
    }

    // 3. 轻量化 2-Hop 桥接跳查（从 Hop-1 Top-3 抽出别名/映射/CamelCase 实体做第二跳补充，耗时 <2ms）
    let twoHopHits = [];
    if (enableTwoHop && !cragMeta.abstained && bm25Hits.length > 0) {
      const bridges = extractBridgeEntities(q, bm25Hits.slice(0, 3), scopes);
      if (bridges.length > 0) {
        const hopPool = new Map();
        const hopQuoted = bridges.map((t) => `"${t.replace(/"/g, '')}"`).join(' OR ');
        try {
          const hopSeg = db.prepare(`
            SELECT f.* FROM memory_facts f
            JOIN memory_facts_seg_fts seg ON f.id = seg.rowid
            WHERE memory_facts_seg_fts MATCH ? AND f.archived = 0 AND ${noInjectClauseF} AND ${visClause}
              AND (f.scope IN (${placeholders})${crossScopeOwnerFts})
            LIMIT 30
          `).all(hopQuoted, ...scopes, ...crossOwnerArgs);
          for (const r of hopSeg) hopPool.set(r.id, r);
        } catch {}
        try {
          const likeSql = bridges.map(() => "(content LIKE ? ESCAPE '\\' OR fact_key LIKE ? ESCAPE '\\')").join(' OR ');
          const likeArgs = [];
          for (const b of bridges) {
            const p = `%${b.replace(/[\\%_]/g, '\\$&')}%`;
            likeArgs.push(p, p);
          }
          const hopLike = db.prepare(`
            SELECT * FROM memory_facts
            WHERE archived = 0 AND ${noInjectClausePlain} AND ${visClausePlain}
              AND (scope IN (${placeholders})${crossScopeOwnerPlain})
              AND (${likeSql})
            LIMIT 30
          `).all(...scopes, ...crossOwnerArgs, ...likeArgs);
          for (const r of hopLike) if (!hopPool.has(r.id)) hopPool.set(r.id, r);
        } catch {}
        // 2-Hop 桥接只补充 Hop-1 未命中的关联记忆，绝不重复计分 Hop-1 既有候选以免将低分干扰顶翻 Hop-1 Top1
        const hop1Ids = new Set(bm25Hits.map((r) => r.id));
        const hopAlive = [...hopPool.values()].filter((r) => {
          if (hop1Ids.has(r.id)) return false;
          if (factDecay(r) <= 0) return false;
          if (cutoffSeq != null && !isChangeHistory) {
            const rSeq = extractRowSeq(r);
            if (rSeq != null && rSeq > cutoffSeq) return false;
          }
          return true;
        });
        if (hopAlive.length > 0) {
          const hopQuery = `${bridges.join(' ')} ${q}`;
          twoHopHits = rankByBm25(hopAlive, hopQuery, {
            getText: (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.content}`,
            getDocumentKey: getFactDocKey,
            minScore: 0.05,
            minEvidenceC: 0.15,
          }).slice(0, 4).map((x) => x.item);
        }
      }
    }

    // 主动按需检索（includeNoInject=true）只返回真正命中证据的记忆，不夹带无关置顶；自动注入保留 ★5 核心置顶常驻
    const pinnedCore = includeNoInject
      ? []
      : aliveCandidates
        .filter((r) => Number(r.importance) >= 5 && (isPrivate || !cleanOwner || !r.owner_uid || String(r.owner_uid) === cleanOwner))
        .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    if (bm25Hits.length === 0 && twoHopHits.length === 0 && pinnedCore.length === 0) {
      return [];
    }

    const rrfChannels = [];
    if (bm25Hits.length > 0) {
      rrfChannels.push({ items: bm25Hits, weight: 2.0 });
      const hitImportanceOrder = [...bm25Hits].sort(
        (a, b) => (Number(b.importance) - Number(a.importance))
          || ((Number(b.updated_at) || 0) - (Number(a.updated_at) || 0)),
      );
      // 重要度/新鲜度仅作温和并列破平（weight=0.12），避免低相关新记忆仅凭时间戳反超 BM25 精确符号 Top1
      rrfChannels.push({ items: hitImportanceOrder, weight: 0.12 });
      // 现值/截止时点查询且候选带显式序次时，仅在 BM25 高相关梯队（>= 0.72 * topScore）内追加最新序次优先通道，
      // 既让同一实体+槽位的最新生效提交胜出，又杜绝同项目无关槽位的高序次提交浑水摸鱼。
      if ((isLatestState || cutoffSeq != null) && bm25Ranked.length >= 2) {
        const topBm25 = bm25Ranked[0].score || 0;
        const relFloor = topBm25 * 0.72;
        const seqOrdered = bm25Ranked
          .filter((x) => x.score >= relFloor)
          .map((x) => ({ r: x.item, seq: extractRowSeq(x.item) }))
          .filter((x) => x.seq != null)
          .sort((a, b) => b.seq - a.seq)
          .map((x) => x.r);
        if (seqOrdered.length >= 2) {
          rrfChannels.push({ items: seqOrdered, weight: 1.05 });
        }
      }
    }
    if (twoHopHits.length > 0) {
      rrfChannels.push({ items: twoHopHits, weight: 0.85 });
    }
    if (pinnedCore.length > 0) {
      rrfChannels.push({ items: pinnedCore, weight: 0.55 });
    }

    const fused = fuseRrfAndMmr(
      rrfChannels,
      {
        limit: lim,
        rrfK: 12,
        mmrLambda: (_skipMmr || isChangeHistory) ? 0.999 : 0.72,
        getId: (r) => r.id,
        getText: (r) => r.content,
        getDocumentKey: getFactDocKey,
        getDecay: factDecay,
        getScoreMultiplier: queryHasNeg ? ((r) => (hasNegationCue(r.content) ? 1.38 : 0.52)) : null,
      },
    );
    return maybeApplyDocOrder(fused, q, preserveDocOrder);
  }

  /**
   * 猫的记忆白盒召回诊断器（「为什么想起来 / 为什么没想起来」）：
   * 对指定会话与 query 逐条输出候选池中的证据饱和度 C、时间衰减系数、命中词元及入选/落选原因。
   */
  function explainRecall({
    scope = '',
    query = '',
    speakerId = '',
    ownerInterop = null,
    limit = 4,
    maxChars = 640,
    includeDm = undefined,
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return { ok: false, selected: [], rejected: [] };
    ensureOwnerFirstEraSynced();
    const sc = String(scope || '').trim() || 'global';
    const q = String(query ?? '').trim();
    const isPrivate = isPrivateMemoryScope(sc);
    const allowDm = includeDm !== undefined ? Boolean(includeDm) : isPrivate;
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '') || (isPrivate && gm ? gm[2] : (/^desktop:pet$/i.test(sc) ? resolveOwnerQq() : ''));
    const lim = Math.min(20, Math.max(1, Number(limit) || 4));
    const thresholdC = DEFAULT_AUTO_INJECT_MIN_EVIDENCE_C;
    const gatedByChitchat = Boolean(q && !passesMemoryQueryGate(q));

    const isWechatScope = /^wechat:/i.test(sc);
    const interopPlan = buildOwnerInteropPlan(sc, isPrivate, cleanSpeaker, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const wcFlag = isWechatScope ? 1 : 0;

    // 拉取该会话相关候选（含已取代归档、永久不注入卡、以及该说话人的私聊事实以解释为何被隔离）
    const extraOwnerSql = interopPlan.crossScopeOwnerPlain || (cleanSpeaker
      ? " OR (owner_uid = ? AND ((? = 1 AND LOWER(scope) LIKE 'wechat:%') OR (? = 0 AND LOWER(scope) NOT LIKE 'wechat:%')))"
      : '');
    const extraOwnerArgs = interopPlan.crossScopeOwnerPlain
      ? interopPlan.crossOwnerArgs
      : (cleanSpeaker ? [cleanSpeaker, wcFlag, wcFlag] : []);
    const inspectRows = db.prepare(`
      SELECT * FROM memory_facts
      WHERE scope IN (${placeholders})${extraOwnerSql}
      ORDER BY archived ASC, importance DESC, updated_at DESC
      LIMIT 100
    `).all(...scopes, ...extraOwnerArgs);

    const actualSelected = recall({
      scope: sc,
      query: q,
      limit: lim,
      includeDm: allowDm,
      includeNoInject: false,
      ownerUid: cleanSpeaker,
      ownerInterop,
      nowMs,
    });
    const selectedIds = new Set(actualSelected.map((r) => r.id));
    const selectedTokenSets = actualSelected.map((r) => ({
      id: r.id,
      tokens: new Set(tokenizeMultilingual(r.content)),
    }));

    const isRowDm = (r) => (r.visibility || 'public') === 'dm'
      || /^desktop:pet$/i.test(String(r.scope || ''))
      || /^private:/i.test(String(r.scope || ''))
      || /:private:/i.test(String(r.scope || ''));
    const computeRowDecay = (r) => computeMemoryDecayFactor(
      Number(r.updated_at) || Number(r.created_at) || 0,
      nowMs,
      { isTransient: isShortTermStateFact(r.content), importance: Number(r.importance) || 3 },
    );
    const factRankText = (r) => `${r.fact_key ? `${r.fact_key} ` : ''}${r.content}`;
    // 仅在与 recall() 完全一致的同场有效候选池上计算 BM25 IDF，杜绝已隔离私聊/归档/no_inject 行稀释词频导致 C 失真
    const eligibleActive = inspectRows.filter((r) => (
      Number(r.archived) === 0
      && Number(r.no_inject) === 0
      && (allowDm || !isRowDm(r))
      && (isPrivate || scopes.includes(r.scope))
      && computeRowDecay(r) > 0
    ));
    const bm25Eligible = (q && !gatedByChitchat && eligibleActive.length > 0)
      ? rankByBm25(eligibleActive, q, {
          getText: factRankText,
          minScore: 0.0001,
          minEvidenceC: 0,
        })
      : [];
    const bm25ById = new Map(bm25Eligible.map((x) => [x.item.id, x]));
    for (const r of inspectRows) {
      if (!q || gatedByChitchat || bm25ById.has(r.id)) continue;
      if (!allowDm && isRowDm(r)) continue;
      const probe = rankByBm25([...eligibleActive, r], q, {
        getText: factRankText,
        minScore: 0.0001,
        minEvidenceC: 0,
      }).find((x) => x.item.id === r.id);
      if (probe) bm25ById.set(r.id, probe);
    }

    const selected = [];
    const rejected = [];

    for (const row of inspectRows) {
      const isDmRow = isRowDm(row);
      const decay = computeRowDecay(row);
      const bm = bm25ById.get(row.id);
      const evidenceC = bm ? bm.evidenceC : 0;
      const bm25Score = bm ? bm.score : 0;
      const matchedTerms = bm ? bm.matchedTerms : [];
      const finalScore = Math.round(evidenceC * Math.max(0, decay) * 10000) / 10000;
      const supersededBy = Number(row.superseded_by) || 0;

      const clarity = computeMemoryClarity(row, nowMs);
      const baseInfo = {
        id: row.id,
        scope: row.scope,
        category: row.category || '其他',
        factKey: row.fact_key || '',
        ownerUid: row.owner_uid || '',
        visibility: isDmRow ? 'dm' : 'public',
        importance: Number(row.importance) || 3,
        hits: Number(row.hits) || 1,
        firstEraProtected: Boolean(row.first_era),
        clarityTier: clarity.tier,
        clarityLabel: clarity.label,
        retentionScore: clarity.retentionScore,
        noInject: Boolean(row.no_inject),
        archived: Boolean(row.archived),
        supersededBy,
        // 群聊诊断视图下若遇到被物理隔离的私聊事实，对正文做脱敏掩码防窥屏，仅提示隔离原因
        content: (!allowDm && isDmRow)
          ? `[私聊专属事实 #${row.id} · 已由物理隐私墙隔离]`
          : row.content,
        evidenceC,
        bm25Score,
        decay: Math.round(decay * 1000) / 1000,
        finalScore,
        matchedTerms,
      };

      if (selectedIds.has(row.id)) {
        let selCode = 'evidence_hit';
        let selReason = '';
        if (!q) {
          const isStar5 = Number(row.importance) >= 5;
          selCode = isStar5 ? 'pinned_core' : 'default_recency';
          selReason = isStar5
            ? '★5 核心记忆置顶常驻（无关键词默认预览）'
            : '无关键词默认按重要度与新鲜度入选';
        } else if (gatedByChitchat) {
          selCode = 'pinned_core';
          selReason = '闲聊门控短路下 ★5 核心记忆常驻';
        } else if (Number(row.importance) >= 5 && evidenceC < thresholdC) {
          selCode = 'pinned_core';
          selReason = '★5 核心记忆置顶常驻';
        } else {
          selCode = 'evidence_hit';
          selReason = `证据过槛入选 (C=${evidenceC} ≥ ${thresholdC}${matchedTerms.length ? `，命中: ${matchedTerms.slice(0, 5).join('/')}` : ''})`;
        }
        selected.push({
          ...baseInfo,
          status: 'selected',
          reasonCode: selCode,
          reason: selReason,
        });
        continue;
      }

      let reasonCode = 'below_evidence';
      let reason = '';
      if (!allowDm && isDmRow) {
        reasonCode = 'dm_isolated';
        reason = '私聊隐私物理隔离（群聊严禁自动注入）';
      } else if (Number(row.archived) === 1) {
        if (supersededBy > 0) {
          reasonCode = 'superseded';
          reason = `已被同键新记忆 #${supersededBy} 即时取代`;
        } else {
          reasonCode = 'archived';
          reason = '已归档停用';
        }
      } else if (Number(row.no_inject) === 1) {
        reasonCode = 'no_inject_card';
        reason = '📌 永久不自动注入卡（仅主动 <lookup> 时调阅）';
      } else if (!isPrivate && !scopes.includes(row.scope)) {
        reasonCode = 'other_group_isolated';
        reason = `跨群作用域隔离 (${row.scope})`;
      } else if (decay <= 0) {
        reasonCode = 'transient_expired';
        reason = '短期瞬时状态已超 36h TTL 自然淡忘';
      } else if (gatedByChitchat) {
        reasonCode = 'chitchat_gated';
        reason = '低信息量闲聊门控短路（仅保留 ★5 置顶核心记忆）';
      } else if (q && evidenceC < thresholdC) {
        reasonCode = evidenceC > 0 ? 'below_evidence' : 'zero_overlap';
        reason = evidenceC > 0
          ? `证据饱和度未过门槛 (C=${evidenceC} < ${thresholdC}，弱匹配: ${matchedTerms.join('/')})`
          : '与当前话题无词级重合 (C=0)';
      } else {
        const rowToks = new Set(tokenizeMultilingual(row.content));
        let dupOfId = 0;
        for (const sel of selectedTokenSets) {
          if (computeJaccardSimilarity(rowToks, sel.tokens) >= 0.55) {
            dupOfId = sel.id;
            break;
          }
        }
        if (dupOfId > 0) {
          reasonCode = 'mmr_dedup';
          reason = `与已入选记忆 #${dupOfId} 表述近似，被 MMR 多样性去重`;
        } else {
          reasonCode = 'budget_trimmed';
          reason = `排序靠后，超出单轮 Top ${lim} 条或 ${maxChars} 字注入预算`;
        }
      }

      rejected.push({
        ...baseInfo,
        status: 'rejected',
        reasonCode,
        reason,
      });
    }

    selected.sort((a, b) => actualSelected.findIndex((x) => x.id === a.id) - actualSelected.findIndex((x) => x.id === b.id));
    rejected.sort((a, b) => (b.evidenceC - a.evidenceC) || (Number(a.archived) - Number(b.archived)) || (b.importance - a.importance));

    return {
      ok: true,
      scope: sc,
      query: q,
      speakerId: cleanSpeaker,
      gatedByChitchat,
      thresholdC,
      selected,
      rejected: rejected.slice(0, 30),
    };
  }

  async function recallAsync({
    scope = '',
    query = '',
    limit = 6,
    includeDm = false,
    includeNoInject = false,
    ownerUid = '',
    ownerInterop = null,
    embedFn = null,
    embedTimeoutMs = 0,
    timing = null,
    vectorWeight = 0.35,
    minVectorSim = undefined,
    minVectorContrast = undefined,
    maxVectorScan = 2000,
    cragMode = 'strict',
    preserveDocOrder = 'auto',
    rerankFn = null,
  } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(20, Math.max(1, Number(limit) || 6));
    const q = String(query ?? '').trim();
    if (!q || typeof embedFn !== 'function' || (!includeNoInject && !passesMemoryQueryGate(q))) {
      if (timing) timing.skipped = true;
      return recall({ scope, query, limit: lim, includeDm, includeNoInject, ownerUid, ownerInterop, cragMode, preserveDocOrder });
    }

    const poolSize = Math.max(12, lim * 3);
    if (!embedIds.has(embedFn)) embedIds.set(embedFn, ++nextEmbedId);
    const cacheKey = embedIds.get(embedFn) + ':' + q;
    let queryVec = getCachedQueryEmbedding(cacheKey);
    if (timing) {
      timing.cached = !!queryVec;
      timing.joined = !queryVec && pendingQueries.has(cacheKey);
    }
    // 将远端请求的等待与同步文本检索重叠，超时预算从请求启动计算。
    let timer;
    let textHits;
    const cragMeta = {};
    const bm25ScoreMap = new Map();
    try {
      let embedding;
      if (!queryVec) {
        embedding = requestEmbedding(cacheKey, q, embedFn).catch(() => null);
        const budgetMs = Number(embedTimeoutMs);
        if (Number.isFinite(budgetMs) && budgetMs > 0) {
          const timeout = new Promise(resolve => {
            timer = setTimeout(() => {
              if (timing) timing.expired = true;
              resolve(null);
            }, Math.max(1, Math.round(budgetMs)));
            timer.unref?.();
          });
          embedding = Promise.race([embedding, timeout]);
        }
        // fetch 的 POST 请求体可能在下一轮才写出。给 I/O 一次轮询机会，
        // 本地向量或快速失败则直接继续，不等两次 immediate。
        const ioTurn = new Promise(resolve => setImmediate(() => setImmediate(resolve)));
        await Promise.race([embedding, ioTurn]);
        if (ctx.closed) return [];
      }
      textHits = recall({
        scope,
        query: q,
        limit: poolSize,
        includeDm,
        includeNoInject,
        ownerUid,
        ownerInterop,
        cragMode,
        preserveDocOrder: false,
        _cragMeta: cragMeta,
        _skipMmr: true,
        _bm25ScoreMap: bm25ScoreMap,
      });
      if (embedding) queryVec = await embedding;
    } finally {
      if (timer) clearTimeout(timer);
    }
    // CRAG-lite 跨实体错归/虚构专有锚点硬拦截：不再让单实体向量相似度覆盖已判定的错归拒答
    if (cragMeta.abstained) {
      if (timing) {
        timing.cragAbstained = cragMeta.reason || 'crag_abstain';
        timing.vectorAdmitted = false;
      }
      return [];
    }
    if (!Array.isArray(queryVec) || queryVec.length === 0) {
      return textHits.slice(0, lim);
    }

    if (ctx.closed) return [];
    const unitQuery = normalizedVector(queryVec);
    if (!unitQuery) return textHits.slice(0, lim);
    const isPrivate = isPrivateMemoryScope(scope);
    const allowDm = Boolean(includeDm || isPrivate);
    const cleanOwner = String(ownerUid || '').trim();
    const isWechatScope = /^wechat:/i.test(String(scope || ''));
    const interopPlan = buildOwnerInteropPlan(scope, isPrivate, cleanOwner, isWechatScope, ownerInterop);
    const scopes = interopPlan.scopes;
    const placeholders = scopes.map(() => '?').join(', ');
    const visClause = allowDm ? '1 = 1' : "(COALESCE(f.visibility, 'public') <> 'dm' AND f.scope NOT LIKE 'private:%' AND f.scope NOT LIKE '%:private:%' AND LOWER(f.scope) <> 'desktop:pet')";
    const noInjectClauseF = includeNoInject ? '1 = 1' : 'COALESCE(f.no_inject, 0) = 0';
    const { crossScopeOwnerFts: ownerClause, crossOwnerArgs: ownerArgs } = interopPlan;

    const vecScoreMap = new Map();
    const candidateMap = new Map(textHits.map(r => [r.id, r]));
    const vectorLimit = Math.min(8000, Math.max(150, Number(maxVectorScan) || 2000));
    const hydrateLimit = Math.min(80, Math.max(24, lim * 4));
    // Read metadata, misses and matched facts from one snapshot. Never keep a
    // transaction open across the asynchronous embedding request.
    db.exec('SAVEPOINT vector_recall');
    try {
      const filters = `f.archived = 0 AND ${noInjectClauseF} AND ${visClause}`;
      let embRows;
      if (!ownerClause) {
        const probeLimit = Math.min(8192, Math.round(vectorLimit * 1.25));
        const select = `SELECT f.id, f.importance, f.updated_at, f.scope, f.visibility, f.owner_uid
          FROM memory_facts f INDEXED BY idx_facts_recall_rank WHERE ${filters} AND f.scope = ?`;
        const sql = scopes.map(() => select).join(' UNION ALL ');
        const probe = db.prepare(`
          SELECT ranked.id, (SELECT dim FROM memory_embeddings WHERE fact_id = ranked.id) AS dim
          FROM (${sql} ORDER BY importance DESC, updated_at DESC, scope, visibility, owner_uid, id LIMIT ?) ranked
        `).all(...scopes, probeLimit);
        const matched = probe.filter(row => row.dim === queryVec.length);
        if (probe.length < probeLimit || matched.length >= vectorLimit) embRows = matched.slice(0, vectorLimit);
      }
      // 向量稀疏或跨会话 owner 可能重叠时，完整查询保证不漏低排名有效向量。
      if (!embRows) {
        embRows = db.prepare(`
          SELECT f.id FROM memory_facts f
          JOIN memory_embeddings e ON f.id = e.fact_id
          WHERE ${filters} AND (f.scope IN (${placeholders}) ${ownerClause}) AND e.dim = ?
          ORDER BY f.importance DESC, f.updated_at DESC LIMIT ?
        `).all(...scopes, ...ownerArgs, queryVec.length, vectorLimit);
      }
      if (!embRows.length) return textHits.slice(0, lim);

      const vectors = loadFactVectors(embRows, timing);
      const topExtra = [];
      for (const { id } of embRows) {
        const sim = scoreFact(vectors.get(id)?.vector, unitQuery);
        if (sim <= 0.05) continue;
        vecScoreMap.set(id, sim);
        if (!candidateMap.has(id)) topExtra.push({ id, sim });
      }
      // 仅对 Top-N 高相似新候选回表读取完整行（避免扫描 2000 条向量时把 1000+ 低分噪声全回表拖慢 P95）
      if (topExtra.length) {
        topExtra.sort((a, b) => b.sim - a.sim);
        const extraIds = topExtra.slice(0, hydrateLimit).map((x) => x.id);
        const facts = readMatchedFacts.all(JSON.stringify(extraIds));
        for (const row of facts) {
          row.vector_json = vectors.get(row.id).raw;
          row.dim = unitQuery.length;
          candidateMap.set(row.id, row);
        }
      }
    } finally {
      db.exec('RELEASE vector_recall');
    }

    const baseVw = Math.min(0.85, Math.max(0.05, Number(vectorWeight) || 0.35));
    // 向量准入门控（Admission Gate · 解决「向量悖论」与无答案题拒答漏水）：
    // 1) 仅靠降权无法阻止 RRF 归一化把无关向量顶进结果集（尤其当词法 textHits 为空或不足 limit 时）；
    // 2) 以背景中位数 bgBaseline 计算尖峰对比度 contrast = topSim - bgBaseline，
    //    在窄锥坍缩（高底噪、低对比度）或绝对相似度不足时直接拒入向量路，
    //    并在准入后按自适应行门槛 rowFloor 剔除尾部低相关向量噪声。
    const simValues = [...vecScoreMap.values()].filter((v) => Number.isFinite(v) && v > 0.05).sort((a, b) => b - a);
    let vw = 0;
    let vectorAdmitted = false;
    let topSim = 0;
    let bgBaseline = 0;
    let contrast = 0;
    let rowFloor = 1;

    if (simValues.length > 0) {
      topSim = simValues[0];
      if (simValues.length >= 5) {
        const mid = Math.floor(simValues.length / 2);
        bgBaseline = simValues.length % 2 === 1
          ? simValues[mid]
          : (simValues[mid - 1] + simValues[mid]) / 2;
      } else if (simValues.length >= 2) {
        const bgSlice = simValues.slice(1);
        bgBaseline = bgSlice.reduce((acc, x) => acc + x, 0) / bgSlice.length;
      }
      contrast = Math.max(0, topSim - bgBaseline);

      const hasLexicalHits = textHits.length > 0;
      // 实测 qwen3-embedding:0.6b 无答案负例 Top1 最高达 0.642（中位 0.535），正例中位 0.846：
      // 词法已拒答（纯向量 OOV 独立挽救）时要求更严的 0.65 + 0.14 对比度，确保无答案题干净拒答；
      // 词法已有证据命中时放宽至 0.54 + 0.10 辅助语义重排与同义补全。
      const defaultAbsGate = hasLexicalHits ? 0.54 : 0.65;
      const absGate = Number.isFinite(Number(minVectorSim))
        ? Math.max(0.05, Math.min(0.99, Number(minVectorSim)))
        : defaultAbsGate;
      const defaultContrastGate = hasLexicalHits
        ? (topSim >= 0.72 ? 0.06 : 0.10)
        : 0.14;
      const contrastGate = Number.isFinite(Number(minVectorContrast))
        ? Math.max(0, Math.min(0.5, Number(minVectorContrast)))
        : defaultContrastGate;

      const passesAbs = topSim >= absGate;
      const passesContrast = simValues.length < 4 || topSim >= 0.78 || contrast >= contrastGate;
      if (passesAbs && passesContrast) {
        vectorAdmitted = true;
        rowFloor = (simValues.length >= 4 && topSim < 0.78)
          ? Math.max(absGate * 0.94, bgBaseline + contrastGate, topSim - 0.15)
          : Math.max(absGate * 0.94, topSim - 0.16);
        // 词法已有明确命中时，按向量峰值置信度自适应缩放向量权重，防止低置信度向量噪声把精准词法命中挤出 Top-K
        if (hasLexicalHits) {
          if (topSim >= 0.74 && contrast >= 0.14) vw = baseVw;
          else if (topSim >= 0.64) vw = Math.min(baseVw, 0.22);
          else vw = Math.min(baseVw, 0.14);
        } else {
          vw = baseVw;
        }
      }
    }

    const nowMs = Date.now();
    const factDecay = (row) => computeMemoryDecayFactor(
      Number(row.updated_at) || Number(row.created_at) || 0,
      nowMs,
      { isTransient: isShortTermStateFact(row.content), importance: Number(row.importance) || 3 },
    );
    const { cutoffSeq, isChangeHistory, isLatestState } = parseQuerySeqCutoff(q);
    const queryHasNeg = hasNegationCue(q);
    const vecRanked = vectorAdmitted
      ? [...candidateMap.values()]
        .filter((r) => {
          if ((vecScoreMap.get(r.id) || 0) < rowFloor) return false;
          if (cutoffSeq != null && !isChangeHistory) {
            const rSeq = extractRowSeq(r);
            if (rSeq != null && rSeq > cutoffSeq) return false;
          }
          return true;
        })
        .sort((a, b) => {
          const sa = (vecScoreMap.get(a.id) || 0) * (queryHasNeg ? (hasNegationCue(a.content) ? 1.18 : 0.80) : 1);
          const sb = (vecScoreMap.get(b.id) || 0) * (queryHasNeg ? (hasNegationCue(b.content) ? 1.18 : 0.80) : 1);
          return sb - sa;
        })
      : [];
    // 主动按需检索（includeNoInject=true）与 recall() 保持一致，绝不夹带无关 ★5 置顶
    const pinnedList = includeNoInject
      ? []
      : [...candidateMap.values()]
        .filter((r) => Number(r.importance) >= 5 && (isPrivate || !cleanOwner || !r.owner_uid || String(r.owner_uid) === cleanOwner))
        .sort((a, b) => (Number(b.updated_at) || 0) - (Number(a.updated_at) || 0));

    if (timing) {
      timing.vectorAdmitted = vectorAdmitted;
      timing.vectorTopSim = Math.round(topSim * 10000) / 10000;
      timing.vectorContrast = Math.round(contrast * 10000) / 10000;
      timing.vectorRowFloor = vectorAdmitted ? Math.round(rowFloor * 10000) / 10000 : null;
      timing.vectorKept = vecRanked.length;
    }

    if (textHits.length === 0 && vecRanked.length === 0 && pinnedList.length === 0) {
      return [];
    }

    const tw = vecRanked.length > 0 ? (1 - vw) : 1;
    const rrfChannels = [];
    if (textHits.length > 0) {
      rrfChannels.push({ items: textHits, weight: tw * 2.2 });
    }
    if (vecRanked.length > 0) {
      rrfChannels.push({ items: vecRanked, weight: vw * 2.2 });
    }
    if (pinnedList.length > 0) {
      rrfChannels.push({ items: pinnedList, weight: 0.5 });
    }
    if (isLatestState || cutoffSeq != null) {
      const topBm25 = bm25ScoreMap.size > 0 ? Math.max(...bm25ScoreMap.values()) : 0;
      const relFloor = topBm25 * 0.72;
      const seqCombined = [...new Map([...textHits, ...vecRanked].map((r) => [r.id, r])).values()]
        .filter((r) => topBm25 <= 0 || (bm25ScoreMap.get(r.id) || 0) >= relFloor)
        .map((r) => ({ r, seq: extractRowSeq(r) }))
        .filter((x) => x.seq != null)
        .sort((a, b) => b.seq - a.seq)
        .map((x) => x.r);
      if (seqCombined.length >= 2) {
        rrfChannels.push({ items: seqCombined, weight: 0.95 });
      }
    }

    const fused = fuseRrfAndMmr(
      rrfChannels,
      {
        limit: typeof rerankFn === 'function' ? Math.min(20, Math.max(lim * 2, lim)) : lim,
        rrfK: 12,
        mmrLambda: isChangeHistory ? 0.96 : 0.72,
        getId: (r) => r.id,
        getText: (r) => r.content,
        getDocumentKey: getFactDocKey,
        getDecay: factDecay,
        getScoreMultiplier: queryHasNeg ? ((r) => (hasNegationCue(r.content) ? 1.38 : 0.52)) : null,
      },
    );

    // 可选零负担终排/核验钩子（默认 null 不触发，允许按需外接本地 Reranker/NLI）
    let finalRows = fused;
    if (typeof rerankFn === 'function' && fused.length > 0) {
      try {
        const reranked = await rerankFn(q, fused);
        if (Array.isArray(reranked)) {
          finalRows = reranked.slice(0, lim);
        }
      } catch {
        finalRows = fused.slice(0, lim);
      }
    } else {
      finalRows = fused.slice(0, lim);
    }

    return maybeApplyDocOrder(finalRows, q, preserveDocOrder);
  }

  function renderProfileHint(prof, isPrivate, uid) {
    const aliases = safeParseJsonArray(prof.aliases_json, 6);
    const tags = safeParseJsonArray(prof.tags_json, 8);
    const jokes = safeParseJsonArray(prof.jokes_json, 4);
    const affScore = roundAffectionScore(prof.affinity);
    const affTrust = roundDimensionScore(prof.trust);
    const affIntimacy = roundDimensionScore(prof.intimacy);
    const affImprint = safeParseJsonObj(prof.emotion_imprint_json);
    const affMilestones = safeParseJsonArray(prof.milestones_json, 12);
    const affLine = ctx.affCfg.enabled
      ? formatMultiDimAffectionPrompt({
        affinity: affScore,
        trust: affTrust,
        intimacy: affIntimacy,
        locked: Boolean(prof.affinity_locked),
        imprint: affImprint,
        milestones: affMilestones,
        streakDays: Number(prof.streak_days) || 0,
        includeHint: ctx.affCfg.injectPromptStyle,
      })
      : `互动好感=${affScore}`;
    const hasMeaningfulAffection = affScore < 0 || affScore >= 10 || affTrust >= 15 || affIntimacy >= 15 || Boolean(prof.affinity_locked);
    if (isPrivate) {
      const nick = prof.dm_nickname || prof.nickname || uid;
      const rel = prof.dm_relation || prof.relation;
      const sum = prof.dm_summary || prof.summary;
      if (sum || rel || hasMeaningfulAffection || tags.length || aliases.length) {
        const desc = [
          nick,
          aliases.length ? `称呼:${aliases.slice(0, 4).join('/')}` : '',
          rel ? `关系:${rel}` : '',
          affLine,
          tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
          sum || '',
        ].filter(Boolean).join(' · ');
        return (`- [私聊画像] ${desc}`);
      }
    } else if (prof.summary || prof.relation || hasMeaningfulAffection || tags.length || jokes.length || aliases.length) {
      // #239 群聊代码层硬隔离私人好友备注/dm_nickname（0 字节入模，防止群聊喊出私下备注）
      const dmNickLower = String(prof.dm_nickname || '').trim().toLowerCase();
      const publicAliases = dmNickLower
        ? aliases.filter((a) => String(a || '').trim().toLowerCase() !== dmNickLower)
        : aliases;
      const publicNick = String(prof.nickname || '').trim();
      const safeNick = (publicNick && (!dmNickLower || publicNick.toLowerCase() !== dmNickLower))
        ? publicNick
        : uid;
      const desc = [
        safeNick,
        publicAliases.length ? `称呼:${publicAliases.slice(0, 4).join('/')}` : '',
        prof.relation ? `关系:${prof.relation}` : '',
        affLine,
        tags.length ? `兴趣:${tags.slice(0, 3).join('/')}` : '',
        prof.summary || '',
        jokes.length ? `梗:${jokes.slice(0, 2).join('/')}` : '',
      ].filter(Boolean).join(' · ');
      return (`- [画像] ${desc}`);
    }
    return '';
  }

  function buildPromptInjection({
    scope = '',
    query = '',
    speakerId = '',
    ownerInterop = null,
    maxChars = 640,
    recordTrace = false,
    precomputedFacts = null,
    includeOwnerPrivate = false,
    nowMs = Date.now(),
  } = {}) {
    if (ctx.closed) return '';
    const sc = String(scope || '');
    const gm = /^(?:(?:qq|wechat):)?(group|private):(\d+)$/i.exec(sc);
    const isDesktopPet = /^desktop:pet$/i.test(sc.trim());
    const isWechatScope = !isDesktopPet && /^wechat:/i.test(sc);
    const wcFlag = isWechatScope ? 1 : 0;
    const isPrivate = isDesktopPet || Boolean(gm && gm[1].toLowerCase() === 'private');
    const cleanSpeaker = String(speakerId || '').replace(/\D/g, '');
    const resolvedOwnerUid = cleanSpeaker || (gm && gm[1].toLowerCase() === 'private' ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
    const baseFacts = Array.isArray(precomputedFacts)
      ? precomputedFacts.filter((f) => f && !f.no_inject && !f.noInject)
      : recall({
        scope: sc,
        query,
        limit: 4,
        includeDm: isPrivate,
        includeNoInject: false,
        ownerUid: resolvedOwnerUid,
        ownerInterop,
        cragMode: isPrivate ? 'strict' : 'soft',
        nowMs,
      });
    // 方案 B：群聊唤醒同步带入主人私聊记忆（显式标注 [私聊·自判是否提及]），不断片且由角色自己斟酌是否公开提及
    const facts = [...baseFacts];
    if (!isPrivate && includeOwnerPrivate && !isWechatScope) {
      const ownerQqNow = resolveOwnerQq();
      if (ownerQqNow) {
        const seenIds = new Set(facts.map((f) => f?.id).filter(Boolean));
        const privFacts = recall({
          scope: `private:${ownerQqNow}`,
          query,
          limit: 3,
          includeDm: true,
          includeNoInject: false,
          ownerUid: ownerQqNow,
          nowMs,
        });
        for (const pf of privFacts) {
          if (!pf || pf.no_inject || pf.noInject) continue;
          if (pf.id && seenIds.has(pf.id)) continue;
          if (pf.id) seenIds.add(pf.id);
          facts.push({ ...pf, _fromOwnerPrivateInGroup: true });
        }
      }
    }
    const speakerLink = resolvedOwnerUid ? findIdentityLink(resolvedOwnerUid, isWechatScope) : null;
    const speakerPeerUid = speakerLink ? (isWechatScope ? speakerLink.qq : speakerLink.wechat) : '';
    const ownerNickCache = new Map();
    const resolveFactOwnerLabel = (fOwnerUid, factScope = '') => {
      const u = String(fOwnerUid || '').trim();
      if (!u) return '';
      const factIsWc = /^wechat:/i.test(String(factScope || ''));
      const cacheKey = `${factIsWc ? 'wc' : 'qq'}:${u}`;
      if (ownerNickCache.has(cacheKey)) return ownerNickCache.get(cacheKey);
      const profGid = gm && factIsWc === isWechatScope
        ? (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]))
        : '';
      let row = profGid
        ? db.prepare(`SELECT nickname, dm_nickname FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, u)
        : null;
      if (!row || !row.nickname) {
        const cw = buildClusterWhereSql(getIdentityCluster(u, factIsWc).members, 'user_id', 'group_id');
        row = db.prepare(`
          SELECT nickname, dm_nickname FROM member_profiles
          WHERE ${cw.sql} AND (nickname <> '' OR dm_nickname <> '')
          ORDER BY updated_at DESC LIMIT 1
        `).get(...cw.args) || row;
      }
      const linkFallback = findIdentityLink(u, factIsWc)?.label || '';
      const nick = sanitizeDisplayName((isPrivate ? (row?.dm_nickname || row?.nickname) : row?.nickname) || linkFallback || '', 30) || u;
      ownerNickCache.set(cacheKey, nick);
      return nick;
    };
    const lines = [];
    for (const f of facts) {
      const fOwner = String(f.owner_uid || '').trim();
      const dmTag = f._fromOwnerPrivateInGroup
        ? '[私聊·自判是否提及] '
        : (f.visibility === 'dm' ? '[私聊] ' : '');
      let ownerTag = '';
      if (fOwner && !f._fromOwnerPrivateInGroup) {
        const nick = resolveFactOwnerLabel(fOwner, f.scope);
        const isCurrentSpeaker = fOwner === cleanSpeaker || Boolean(speakerPeerUid && fOwner === speakerPeerUid);
        ownerTag = (!isPrivate && cleanSpeaker && !isCurrentSpeaker)
          ? `[群友 ${nick}] `
          : `[${nick}] `;
      }
      const renderedLine = formatFactByClarity(f, nowMs, { dmTag, ownerTag });
      if (renderedLine) lines.push(renderedLine);
    }
    if ((gm || isDesktopPet) && (speakerId || isPrivate)) {
      const profGid = isDesktopPet
        ? 'private'
        : (isWechatScope ? (isPrivate ? 'wechat:private' : `wechat:${gm[2]}`) : (isPrivate ? 'private' : gm[2]));
      const uid = cleanSpeaker || (isPrivate && gm ? gm[2] : (isDesktopPet ? resolveOwnerQq() : ''));
      let prof = (uid && profGid)
        ? db.prepare(`SELECT * FROM member_profiles WHERE group_id = ? AND user_id = ?`).get(profGid, uid)
        : null;
      if (isPrivate && uid && (!prof || (!prof.dm_nickname && !prof.dm_relation && !prof.dm_summary))) {
        const crossProf = db.prepare(`
          SELECT * FROM member_profiles WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN dm_summary <> '' OR dm_nickname <> '' OR dm_relation <> '' THEN 0 ELSE 1 END), updated_at DESC
          LIMIT 1
        `).get(uid, wcFlag, wcFlag);
        if (crossProf) {
          prof = prof
            ? {
                ...prof,
                dm_nickname: prof.dm_nickname || crossProf.dm_nickname || '',
                dm_relation: prof.dm_relation || crossProf.dm_relation || '',
                dm_summary: prof.dm_summary || crossProf.dm_summary || '',
                summary: prof.summary || crossProf.summary || '',
                relation: prof.relation || crossProf.relation || '',
                tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(crossProf.tags_json, 8)])].slice(0, 8)),
                aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(crossProf.aliases_json, 8)])].slice(0, 8)),
              }
            : crossProf;
        }
      }
      const profLink = uid ? findIdentityLink(uid, isWechatScope) : null;
      const peerUid = profLink ? (isWechatScope ? profLink.qq : profLink.wechat) : '';
      if (peerUid) {
        const peerWcFlag = isWechatScope ? 0 : 1;
        const peerProf = db.prepare(`
          SELECT * FROM member_profiles
          WHERE user_id = ?
            AND ((? = 1 AND LOWER(group_id) LIKE 'wechat:%') OR (? = 0 AND LOWER(group_id) NOT LIKE 'wechat:%'))
          ORDER BY (CASE WHEN group_id IN ('private', 'wechat:private') THEN 0 ELSE 1 END), affinity DESC, updated_at DESC
          LIMIT 1
        `).get(peerUid, peerWcFlag, peerWcFlag);
        if (peerProf) {
          if (!prof) {
            prof = {
              ...peerProf,
              nickname: peerProf.nickname || profLink.label || uid,
              dm_nickname: isPrivate ? (peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (peerProf.dm_summary || '') : '',
            };
          } else {
            const useLocked = prof.affinity_locked ? prof : (peerProf.affinity_locked ? peerProf : null);
            prof = {
              ...prof,
              nickname: prof.nickname || peerProf.nickname || profLink.label || uid,
              summary: prof.summary || peerProf.summary || '',
              relation: prof.relation || peerProf.relation || '',
              dm_nickname: isPrivate ? (prof.dm_nickname || peerProf.dm_nickname || '') : '',
              dm_relation: isPrivate ? (prof.dm_relation || peerProf.dm_relation || '') : '',
              dm_summary: isPrivate ? (prof.dm_summary || peerProf.dm_summary || '') : '',
              affinity: useLocked ? useLocked.affinity : Math.max(Number(prof.affinity) || 0, Number(peerProf.affinity) || 0),
              trust: Math.max(Number(prof.trust) || 0, Number(peerProf.trust) || 0),
              intimacy: Math.max(Number(prof.intimacy) || 0, Number(peerProf.intimacy) || 0),
              affinity_locked: Boolean(prof.affinity_locked || peerProf.affinity_locked),
              streak_days: Math.max(Number(prof.streak_days) || 0, Number(peerProf.streak_days) || 0),
              tags_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.tags_json, 8), ...safeParseJsonArray(peerProf.tags_json, 8)])].slice(0, 8)),
              aliases_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.aliases_json, 8), ...safeParseJsonArray(peerProf.aliases_json, 8)])].slice(0, 8)),
              jokes_json: JSON.stringify([...new Set([...safeParseJsonArray(prof.jokes_json, 8), ...safeParseJsonArray(peerProf.jokes_json, 8)])].slice(0, 8)),
              milestones_json: (!prof.milestones_json || prof.milestones_json === '[]') ? (peerProf.milestones_json || '[]') : prof.milestones_json,
              emotion_imprint_json: (!prof.emotion_imprint_json || prof.emotion_imprint_json === '{}') ? (peerProf.emotion_imprint_json || '{}') : prof.emotion_imprint_json,
            };
          }
        }
      }
      if (prof) {
        // Re-read the profile before reuse, including external edits and DM overrides.
        const hintKey = JSON.stringify([sc, uid, isPrivate, ctx.affCfg.enabled, ctx.affCfg.injectPromptStyle, prof]);
        let hint = profileHints.get(hintKey);
        if (hint === undefined) {
          hint = renderProfileHint(prof, isPrivate, uid);
          if (hintKey.length < 16384) {
            profileHints.set(hintKey, hint);
            if (profileHints.size > 64) profileHints.delete(profileHints.keys().next().value);
          }
        }
        if (hint) lines.push(hint);
      }
    }
    if (!lines.length) return '';
    const header = isPrivate ? '【L1/L2 私聊与跨场景记忆召回】' : '【L1/L2 分层长期记忆召回】';
    const rawText = `${header}\n${lines.join('\n')}`;
    const cap = Math.max(150, Math.min(1200, Number(maxChars) || 640));
    const finalText = rawText.length <= cap ? rawText : `${rawText.slice(0, cap - 1)}…`;
    if (recordTrace) {
      try {
        db.prepare(`
          INSERT INTO memory_recalls(scope, speaker_id, query, hit_count, preview, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(sc.slice(0, 64), String(speakerId || '').slice(0, 48), String(query || '').slice(0, 120), lines.length, finalText.slice(0, 240), nowMs);
        const rCnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_recalls`).get()?.c) || 0;
        if (rCnt > 300) {
          const cut = db.prepare(`SELECT id FROM memory_recalls ORDER BY id DESC LIMIT 1 OFFSET 299`).get();
          if (cut?.id) db.prepare(`DELETE FROM memory_recalls WHERE id < ?`).run(cut.id);
        }
      } catch {}
    }
    return finalText;
  }

  function listRecentRecalls({ scope = '', limit = 40 } = {}) {
    if (ctx.closed) return [];
    const lim = Math.min(100, Math.max(1, Number(limit) || 40));
    const sc = String(scope ?? '').trim();
    const rows = sc
      ? db.prepare(`SELECT * FROM memory_recalls WHERE scope = ? ORDER BY id DESC LIMIT ?`).all(sc, lim)
      : db.prepare(`SELECT * FROM memory_recalls ORDER BY id DESC LIMIT ?`).all(lim);
    return rows.map((r) => ({
      id: r.id,
      scope: r.scope || '',
      speakerId: r.speaker_id || '',
      query: r.query || '',
      hitCount: Number(r.hit_count) || 0,
      preview: r.preview || '',
      createdAt: Number(r.created_at) || 0,
    }));
  }

  return {
    normalizedVector,
    loadFactVectors,
    scoreFact,
    requestEmbedding,
    getCachedQueryEmbedding,
    rememberQueryEmbedding,
    recall,
    explainRecall,
    recallAsync,
    openVerbatim,
    renderProfileHint,
    buildPromptInjection,
    listRecentRecalls,
  };
}
