/**
 * SQLite Schema 初始化、迁移、热备份、审计与预编译语句 (src/sqlite/schema.js)
 */
import fs from 'node:fs';
import path from 'node:path';
import { MEMORY_SCHEMA_VERSION, buildCjkFtsTerms, sanitizeDisplayName } from './utils.js';

export function initSchemaAndMigrate(ctx) {
  const { db, stateDir, log } = ctx;

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS raw_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      group_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      is_self INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_raw_scope_time ON raw_events(scope, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_raw_group_user ON raw_events(group_id, user_id, created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS raw_events_fts USING fts5(
      text,
      nickname,
      scope UNINDEXED,
      content='raw_events',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_raw_events_ai AFTER INSERT ON raw_events BEGIN
      INSERT INTO raw_events_fts(rowid, text, nickname, scope) VALUES (new.id, new.text, new.nickname, new.scope);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_raw_events_ad AFTER DELETE ON raw_events BEGIN
      INSERT INTO raw_events_fts(raw_events_fts, rowid, text, nickname, scope) VALUES ('delete', old.id, old.text, old.nickname, old.scope);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_raw_events_au AFTER UPDATE ON raw_events BEGIN
      INSERT INTO raw_events_fts(raw_events_fts, rowid, text, nickname, scope) VALUES ('delete', old.id, old.text, old.nickname, old.scope);
      INSERT INTO raw_events_fts(rowid, text, nickname, scope) VALUES (new.id, new.text, new.nickname, new.scope);
    END;

    CREATE TABLE IF NOT EXISTS memory_facts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT 'global',
      kind TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      importance INTEGER NOT NULL DEFAULT 3,
      hits INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_facts_scope_time ON memory_facts(scope, updated_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_facts_fts USING fts5(
      content,
      scope UNINDEXED,
      content='memory_facts',
      content_rowid='id',
      tokenize='unicode61'
    );

    CREATE TRIGGER IF NOT EXISTS trg_facts_ai AFTER INSERT ON memory_facts BEGIN
      INSERT INTO memory_facts_fts(rowid, content, scope) VALUES (new.id, new.content, new.scope);
    END;
    CREATE TRIGGER IF NOT EXISTS trg_facts_ad AFTER DELETE ON memory_facts BEGIN
      INSERT INTO memory_facts_fts(memory_facts_fts, rowid, content, scope) VALUES ('delete', old.id, old.content, old.scope);
    END;
    CREATE TABLE IF NOT EXISTS member_profiles (
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      nickname TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      tags_json TEXT NOT NULL DEFAULT '[]',
      msg_count INTEGER NOT NULL DEFAULT 0,
      interaction_count INTEGER NOT NULL DEFAULT 0,
      affinity INTEGER NOT NULL DEFAULT 0,
      last_seen_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profiles_group_aff ON member_profiles(group_id, affinity DESC, last_seen_at DESC);

    CREATE TABLE IF NOT EXISTS sleep_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at INTEGER NOT NULL,
      merged_facts INTEGER NOT NULL DEFAULT 0,
      pruned_facts INTEGER NOT NULL DEFAULT 0,
      updated_profiles INTEGER NOT NULL DEFAULT 0,
      trimmed_events INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS group_memories (
      scope TEXT PRIMARY KEY,
      summary TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS member_relations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      owner_uid TEXT NOT NULL DEFAULT '',
      target_uid TEXT NOT NULL DEFAULT '',
      target_name TEXT NOT NULL DEFAULT '',
      relation TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_relations_owner ON member_relations(owner_uid, scope);

    CREATE TABLE IF NOT EXISTS memory_audits (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      target_id TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audits_time ON memory_audits(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS memory_recalls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      speaker_id TEXT NOT NULL DEFAULT '',
      query TEXT NOT NULL DEFAULT '',
      hit_count INTEGER NOT NULL DEFAULT 0,
      preview TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_recalls_time ON memory_recalls(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS memory_conflicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      owner_uid TEXT NOT NULL DEFAULT '',
      fact_key TEXT NOT NULL DEFAULT '',
      left_fact_id INTEGER NOT NULL,
      right_fact_id INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      resolution TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_conflicts_status ON memory_conflicts(status, created_at DESC);

    CREATE TABLE IF NOT EXISTS memory_embeddings (
      fact_id INTEGER PRIMARY KEY,
      model TEXT NOT NULL DEFAULT '',
      dim INTEGER NOT NULL DEFAULT 0,
      vector_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_mem_emb_model ON memory_embeddings(model, updated_at DESC);

    CREATE TABLE IF NOT EXISTS member_affection_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT '',
      group_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      nickname TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'llm',
      raw_delta REAL NOT NULL DEFAULT 0,
      applied_delta REAL NOT NULL DEFAULT 0,
      before_score REAL NOT NULL DEFAULT 0,
      after_score REAL NOT NULL DEFAULT 0,
      stage_key TEXT NOT NULL DEFAULT '',
      stage_label TEXT NOT NULL DEFAULT '',
      damped INTEGER NOT NULL DEFAULT 0,
      damper_note TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      date_str TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_affection_logs_user_date ON member_affection_logs(user_id, date_str, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_affection_logs_time ON member_affection_logs(created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS memory_dlq (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_type TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      group_id TEXT NOT NULL DEFAULT '',
      user_id TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      error_message TEXT NOT NULL DEFAULT '',
      retry_count INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_dlq_status ON memory_dlq(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS memory_wiki (
      wiki_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      title TEXT NOT NULL,
      markdown TEXT NOT NULL,
      fact_count INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_wiki_scope ON memory_wiki(scope, kind, updated_at DESC);

    CREATE TABLE IF NOT EXISTS memory_watermarks (
      scope TEXT PRIMARY KEY,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      last_event_ts INTEGER NOT NULL DEFAULT 0,
      processed_batches INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);

  function ensureColumns(table, columnDefs) {
    const cols = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
    for (const [col, def] of columnDefs) {
      if (!cols.has(col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    }
  }

  ensureColumns('memory_facts', [
    ['category', "TEXT NOT NULL DEFAULT '其他'"],
    ['fact_key', "TEXT NOT NULL DEFAULT ''"],
    ['event_date', "TEXT NOT NULL DEFAULT ''"],
    ['owner_uid', "TEXT NOT NULL DEFAULT ''"],
    ['visibility', "TEXT NOT NULL DEFAULT 'public'"],
    ['no_inject', 'INTEGER NOT NULL DEFAULT 0'],
    ['first_era', 'INTEGER NOT NULL DEFAULT 0'],
    ['archived', 'INTEGER NOT NULL DEFAULT 0'],
    ['superseded_by', 'INTEGER NOT NULL DEFAULT 0'],
  ]);

  try {
    const rawTotal = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events`).get()?.c) || 0;
    if (rawTotal > 0) {
      const ftsTotal = Number(db.prepare(`SELECT COUNT(*) AS c FROM raw_events_fts`).get()?.c) || 0;
      if (ftsTotal === 0) {
        db.exec(`INSERT INTO raw_events_fts(raw_events_fts) VALUES('rebuild');`);
      }
    }
  } catch (err) {
    log(`[memory-sqlite] 回填 raw_events_fts 失败: ${err?.message ?? err}`);
  }

  ensureColumns('member_profiles', [
    ['aliases_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['relation', "TEXT NOT NULL DEFAULT ''"],
    ['relation_source', "TEXT NOT NULL DEFAULT ''"],
    ['summary_source', "TEXT NOT NULL DEFAULT ''"],
    ['dm_nickname', "TEXT NOT NULL DEFAULT ''"],
    ['dm_relation', "TEXT NOT NULL DEFAULT ''"],
    ['dm_relation_source', "TEXT NOT NULL DEFAULT ''"],
    ['dm_summary', "TEXT NOT NULL DEFAULT ''"],
    ['dm_summary_source', "TEXT NOT NULL DEFAULT ''"],
    ['jokes_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['affinity_locked', 'INTEGER NOT NULL DEFAULT 0'],
    ['nickname_locked', 'INTEGER NOT NULL DEFAULT 0'],
    ['affinity_note', "TEXT NOT NULL DEFAULT ''"],
    ['affinity_updated_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['trust', 'REAL NOT NULL DEFAULT 0'],
    ['intimacy', 'REAL NOT NULL DEFAULT 0'],
    ['streak_days', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_interaction_date', "TEXT NOT NULL DEFAULT ''"],
    ['emotion_imprint_json', "TEXT NOT NULL DEFAULT '{}'"],
    ['milestones_json', "TEXT NOT NULL DEFAULT '[]'"],
  ]);

  // 旧库只替换一次触发器。计数和时间戳变化无需重写 FTS，保留已有分词数据。
  const updateTrigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='trg_facts_au'").get();
  if (!updateTrigger?.sql?.includes('old.content IS NOT new.content')) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS trg_facts_au;
        CREATE TRIGGER trg_facts_au AFTER UPDATE ON memory_facts
            WHEN old.content IS NOT new.content OR old.scope IS NOT new.scope OR old.id IS NOT new.id BEGIN
          INSERT INTO memory_facts_fts(memory_facts_fts, rowid, content, scope) VALUES ('delete', old.id, old.content, old.scope);
          INSERT INTO memory_facts_fts(rowid, content, scope) VALUES (new.id, new.content, new.scope);
        END;
      `);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_kv_meta (
      meta_key TEXT PRIMARY KEY,
      meta_value TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_facts_active_vis ON memory_facts(archived, scope, visibility, owner_uid);
    CREATE INDEX IF NOT EXISTS idx_facts_recall_rank
      ON memory_facts(scope, importance DESC, updated_at DESC, visibility, owner_uid) WHERE archived = 0;
    CREATE INDEX IF NOT EXISTS idx_facts_recall_pinned
      ON memory_facts(scope, updated_at DESC, visibility, owner_uid)
      WHERE archived = 0 AND importance >= 5 AND COALESCE(no_inject, 0) = 0;
    CREATE INDEX IF NOT EXISTS idx_raw_events_scope_id ON raw_events(scope, id);
    CREATE INDEX IF NOT EXISTS idx_raw_events_group_id ON raw_events(group_id, id);

    CREATE VIRTUAL TABLE IF NOT EXISTS raw_events_seg_fts USING fts5(
      terms,
      tokenize='unicode61'
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memory_facts_seg_fts USING fts5(
      terms,
      tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS trg_raw_events_seg_ad AFTER DELETE ON raw_events BEGIN
      DELETE FROM raw_events_seg_fts WHERE rowid = old.id;
    END;
    CREATE TRIGGER IF NOT EXISTS trg_memory_facts_seg_ad AFTER DELETE ON memory_facts BEGIN
      DELETE FROM memory_facts_seg_fts WHERE rowid = old.id;
    END;
  `);

  function getSchemaVersion() {
    if (ctx.closed) return 0;
    try {
      return Number(db.prepare('PRAGMA user_version').get()?.user_version) || 0;
    } catch {
      return 0;
    }
  }

  function createHotBackup({ reason = 'manual', maxBackups = 3 } = {}) {
    if (ctx.closed) return { ok: false, error: 'ctx.closed' };
    try {
      const backupsDir = path.join(stateDir, 'backups');
      fs.mkdirSync(backupsDir, { recursive: true });
      const curVer = getSchemaVersion();
      const safeReason = String(reason || 'manual').replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 32) || 'manual';
      const fileName = `memory-v2.v${curVer}-${Date.now()}-${safeReason}.bak.sqlite`;
      const backupPath = path.join(backupsDir, fileName);
      const escapedPath = backupPath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escapedPath}';`);
      const cap = Math.max(1, Math.min(20, Math.round(Number(maxBackups) || 3)));
      const files = fs.readdirSync(backupsDir)
        .filter((f) => /^memory-v2\..*\.bak\.sqlite$/i.test(f))
        .map((f) => {
          const full = path.join(backupsDir, f);
          let mtimeMs = 0;
          try { mtimeMs = fs.statSync(full).mtimeMs || 0; } catch {}
          return { name: f, full, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
      for (const stale of files.slice(cap)) {
        try { fs.rmSync(stale.full, { force: true }); } catch {}
      }
      return { ok: true, backupPath, schemaVersion: curVer };
    } catch (err) {
      log(`[memory-sqlite] 热备份失败: ${err?.message ?? err}`);
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  try {
    const prevSchemaVer = getSchemaVersion();
    if (prevSchemaVer < MEMORY_SCHEMA_VERSION) {
      const existingDataCount = (
        (Number(db.prepare('SELECT COUNT(*) AS c FROM raw_events').get()?.c) || 0)
        + (Number(db.prepare('SELECT COUNT(*) AS c FROM memory_facts').get()?.c) || 0)
        + (Number(db.prepare('SELECT COUNT(*) AS c FROM member_profiles').get()?.c) || 0)
      );
      if (existingDataCount > 0) {
        createHotBackup({ reason: `migrate_v${prevSchemaVer}_to_v${MEMORY_SCHEMA_VERSION}` });
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec('DELETE FROM raw_events_seg_fts; DELETE FROM memory_facts_seg_fts;');
        const insRawSeg = db.prepare('INSERT INTO raw_events_seg_fts(rowid, terms) VALUES (?, ?)');
        const allEvents = db.prepare('SELECT id, nickname, text FROM raw_events').all();
        for (const ev of allEvents) {
          const terms = buildCjkFtsTerms(`${ev.nickname || ''} ${ev.text || ''}`);
          if (terms) insRawSeg.run(ev.id, terms);
        }
        const insFactSeg = db.prepare('INSERT INTO memory_facts_seg_fts(rowid, terms) VALUES (?, ?)');
        const allFacts = db.prepare('SELECT id, fact_key, content FROM memory_facts').all();
        for (const fc of allFacts) {
          const terms = buildCjkFtsTerms(`${fc.fact_key || ''} ${fc.content || ''}`);
          if (terms) insFactSeg.run(fc.id, terms);
        }
        db.exec(`PRAGMA user_version = ${MEMORY_SCHEMA_VERSION};`);
        db.exec('COMMIT');
      } catch (migErr) {
        try { db.exec('ROLLBACK'); } catch {}
        throw migErr;
      }
    }
  } catch (err) {
    log(`[memory-sqlite] Schema v${MEMORY_SCHEMA_VERSION} 迁移/CJK FTS 回填失败: ${err?.message ?? err}`);
  }

  // 清洗早期从协议端带入的 NTQQ 群名片 Protobuf 扩展字节与控制字符（如 □□□、$²、$®）
  try {
    const dirtyEvents = db.prepare(`SELECT id, group_id, user_id, nickname FROM raw_events WHERE nickname <> ''`).all();
    const stmtFixEventNick = db.prepare(`UPDATE raw_events SET nickname = ? WHERE id = ?`);
    const fixedByMember = new Map();
    for (const r of dirtyEvents) {
      if (/[\u0000-\u001F\u007F-\u009F\uFFFD]/.test(String(r.nickname || ''))) {
        const cn = sanitizeDisplayName(r.nickname, 40);
        if (cn !== r.nickname) {
          stmtFixEventNick.run(cn, r.id);
          if (cn && r.group_id && r.user_id) {
            fixedByMember.set(`${r.group_id}:${r.user_id}`, { gid: r.group_id, uid: r.user_id, nick: cn });
          }
        }
      }
    }
    const stmtSetCleanNick = db.prepare(`UPDATE member_profiles SET nickname = ? WHERE group_id = ? AND user_id = ?`);
    for (const item of fixedByMember.values()) {
      stmtSetCleanNick.run(item.nick, item.gid, item.uid);
    }
    const dirtyProfs = db.prepare(`SELECT group_id, user_id, nickname, dm_nickname FROM member_profiles`).all();
    const stmtFixNick = db.prepare(`UPDATE member_profiles SET nickname = ?, dm_nickname = ? WHERE group_id = ? AND user_id = ?`);
    for (const r of dirtyProfs) {
      const stripLegacyTail = (s) => sanitizeDisplayName(String(s || '').replace(/\$[\u00A0-\u00FF]+$/g, ''), 40);
      const cn = stripLegacyTail(r.nickname);
      const cdn = stripLegacyTail(r.dm_nickname);
      if (cn !== (r.nickname || '') || cdn !== (r.dm_nickname || '')) {
        stmtFixNick.run(cn, cdn, r.group_id, r.user_id);
      }
    }
  } catch {}

  function writeAudit(action, targetType, scope = '', targetId = '', detail = '', nowMs = Date.now()) {
    if (ctx.closed) return;
    try {
      db.prepare(`
        INSERT INTO memory_audits(action, target_type, scope, target_id, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        String(action || '').slice(0, 32),
        String(targetType || '').slice(0, 24),
        String(scope || '').slice(0, 64),
        String(targetId || '').slice(0, 64),
        String(detail || '').slice(0, 240),
        Number(nowMs) || Date.now(),
      );
      const cnt = Number(db.prepare(`SELECT COUNT(*) AS c FROM memory_audits`).get()?.c) || 0;
      if (cnt > 500) {
        const cut = db.prepare(`SELECT id FROM memory_audits ORDER BY id DESC LIMIT 1 OFFSET 499`).get();
        if (cut?.id) db.prepare(`DELETE FROM memory_audits WHERE id < ?`).run(cut.id);
      }
    } catch {}
  }

  const stmtInsertEvent = db.prepare(`
    INSERT INTO raw_events(scope, group_id, user_id, nickname, text, is_self, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  const stmtUpsertActivity = db.prepare(`
    INSERT INTO member_profiles(group_id, user_id, nickname, summary, tags_json, msg_count, interaction_count, affinity, last_seen_at, updated_at)
    VALUES (?, ?, ?, '', '[]', 1, ?, MIN(?, ?), ?, ?)
    ON CONFLICT(group_id, user_id) DO UPDATE SET
      nickname = CASE
        WHEN COALESCE(member_profiles.nickname_locked, 0) = 1 AND member_profiles.nickname <> '' THEN member_profiles.nickname
        WHEN excluded.nickname <> '' THEN excluded.nickname
        ELSE member_profiles.nickname
      END,
      msg_count = member_profiles.msg_count + 1,
      interaction_count = member_profiles.interaction_count + excluded.interaction_count,
      affinity = CASE
        WHEN COALESCE(member_profiles.affinity_locked, 0) = 1 THEN member_profiles.affinity
        WHEN member_profiles.affinity < 0 THEN member_profiles.affinity
        WHEN ? <= 0 OR member_profiles.affinity >= ? THEN member_profiles.affinity
        ELSE MIN(?, member_profiles.affinity + excluded.affinity)
      END,
      last_seen_at = MAX(member_profiles.last_seen_at, excluded.last_seen_at),
      updated_at = excluded.updated_at
  `);
  const stmtSelectScopeFacts = db.prepare(`
    SELECT id, scope, kind, category, fact_key, event_date, owner_uid, visibility, no_inject, COALESCE(first_era, 0) AS first_era, superseded_by, content, importance, hits, created_at, updated_at
    FROM memory_facts WHERE scope = ? AND archived = 0 ORDER BY updated_at DESC LIMIT 150
  `);
  const stmtInsertFact = db.prepare(`
    INSERT INTO memory_facts(scope, kind, category, fact_key, event_date, owner_uid, visibility, no_inject, first_era, archived, content, importance, hits, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 1, ?, ?)
  `);
  const stmtBumpFact = db.prepare(`
    UPDATE memory_facts SET hits = hits + 1, importance = MAX(importance, ?), no_inject = MAX(COALESCE(no_inject, 0), ?), first_era = MAX(COALESCE(first_era, 0), ?), updated_at = ? WHERE id = ?
  `);
  const stmtDeleteFact = db.prepare(`DELETE FROM memory_facts WHERE id = ?`);
  const stmtDelRawSegFts = db.prepare(`DELETE FROM raw_events_seg_fts WHERE rowid = ?`);
  const stmtInsRawSegFts = db.prepare(`INSERT INTO raw_events_seg_fts(rowid, terms) VALUES (?, ?)`);
  const stmtDelFactSegFts = db.prepare(`DELETE FROM memory_facts_seg_fts WHERE rowid = ?`);
  const stmtInsFactSegFts = db.prepare(`INSERT INTO memory_facts_seg_fts(rowid, terms) VALUES (?, ?)`);

  function upsertRawEventSegFts(rowId, nickname, text) {
    const id = Number(rowId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    try {
      stmtDelRawSegFts.run(id);
      const terms = buildCjkFtsTerms(`${nickname || ''} ${text || ''}`);
      if (terms) stmtInsRawSegFts.run(id, terms);
    } catch {}
  }

  function upsertMemoryFactSegFts(rowId, content, factKey = '') {
    const id = Number(rowId);
    if (!Number.isSafeInteger(id) || id <= 0) return;
    try {
      stmtDelFactSegFts.run(id);
      const terms = buildCjkFtsTerms(`${factKey || ''} ${content || ''}`);
      if (terms) stmtInsFactSegFts.run(id, terms);
    } catch {}
  }

  ctx.stmts = {
    stmtInsertEvent,
    stmtUpsertActivity,
    stmtSelectScopeFacts,
    stmtInsertFact,
    stmtBumpFact,
    stmtDeleteFact,
    stmtDelRawSegFts,
    stmtInsRawSegFts,
    stmtDelFactSegFts,
    stmtInsFactSegFts,
  };

  return {
    getSchemaVersion,
    createHotBackup,
    writeAudit,
    upsertRawEventSegFts,
    upsertMemoryFactSegFts,
  };
}
