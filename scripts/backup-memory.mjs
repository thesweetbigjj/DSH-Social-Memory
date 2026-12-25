#!/usr/bin/env node
/**
 * DSH-Social-Memory · 零依赖在线热备份与完整性校验工具 (scripts/backup-memory.mjs)
 *
 * 功能：
 * 1. 使用 SQLite 原生 `VACUUM INTO` 安全导出一致性的热备快照（不锁主业务、不损坏 WAL）；
 * 2. 对导出的快照执行 `PRAGMA integrity_check` 与核心表行数核验；
 * 3. 可选附带备份 Markdown 台账文件（--ledger-dir）；
 * 4. 自动滚动清理旧快照，默认保留最近 14 份（--keep=14）。
 *
 * 用法：
 *   node scripts/backup-memory.mjs
 *   node scripts/backup-memory.mjs --state-dir=./state --out-dir=./state/backups --keep=14
 *   node scripts/backup-memory.mjs --state-dir=./state --ledger-dir=/path/to/ledger --keep=30
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function parseArgs(argv) {
  const args = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq > 2) {
      args[raw.slice(2, eq)] = raw.slice(eq + 1);
    } else {
      args[raw.slice(2)] = true;
    }
  }
  return args;
}

function formatStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export function runColdBackup({
  stateDir = path.resolve(process.cwd(), 'state'),
  outDir = '',
  ledgerDir = '',
  keep = 14,
  dbName = 'memory-v2.sqlite',
} = {}) {
  const srcDb = path.resolve(stateDir, dbName);
  if (!fs.existsSync(srcDb)) {
    throw new Error(`未找到源数据库: ${srcDb}`);
  }

  const targetDir = path.resolve(outDir || path.join(stateDir, 'backups'));
  fs.mkdirSync(targetDir, { recursive: true });

  const stamp = formatStamp();
  const snapFile = path.join(targetDir, `memory-v2.${stamp}.bak.sqlite`);
  const escaped = snapFile.replace(/'/g, "''");

  const srcConn = new DatabaseSync(srcDb, { readOnly: true });
  try {
    srcConn.exec(`VACUUM INTO '${escaped}';`);
  } finally {
    srcConn.close();
  }

  // 完整性校验 + 核心表行数抽查
  const verifyConn = new DatabaseSync(snapFile, { readOnly: true });
  let integrity = '';
  const counts = {};
  try {
    const row = verifyConn.prepare('PRAGMA integrity_check;').get();
    integrity = String(row?.integrity_check || Object.values(row || {})[0] || '');
    if (integrity.toLowerCase() !== 'ok') {
      throw new Error(`备份库完整性校验失败: ${integrity}`);
    }
    for (const table of ['raw_events', 'memory_facts', 'member_profiles', 'member_relations']) {
      try {
        counts[table] = Number(verifyConn.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get()?.c || 0);
      } catch {
        counts[table] = null;
      }
    }
  } finally {
    verifyConn.close();
  }

  // 可选同步快照 Markdown 台账目录中的核心 .md 文件
  let ledgerSnapshotDir = null;
  let ledgerFilesCopied = 0;
  if (ledgerDir && fs.existsSync(ledgerDir)) {
    ledgerSnapshotDir = path.join(targetDir, `ledger-${stamp}`);
    fs.mkdirSync(ledgerSnapshotDir, { recursive: true });
    for (const entry of fs.readdirSync(ledgerDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      fs.copyFileSync(path.join(ledgerDir, entry.name), path.join(ledgerSnapshotDir, entry.name));
      ledgerFilesCopied += 1;
    }
  }

  // 滚动清理超出保留份数的旧快照
  const keepCount = Math.max(1, Math.min(365, Math.round(Number(keep) || 14)));
  const existing = fs.readdirSync(targetDir)
    .filter((f) => /^memory-v2\..*\.bak\.sqlite$/i.test(f))
    .map((f) => {
      const full = path.join(targetDir, f);
      return { name: f, full, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  let pruned = 0;
  for (const old of existing.slice(keepCount)) {
    try {
      fs.unlinkSync(old.full);
      pruned += 1;
    } catch {}
  }

  const sizeBytes = fs.statSync(snapFile).size;
  return {
    ok: true,
    source: srcDb,
    backupPath: snapFile,
    sizeBytes,
    integrity,
    counts,
    ledgerSnapshotDir,
    ledgerFilesCopied,
    keptBackups: Math.min(existing.length, keepCount),
    prunedBackups: pruned,
  };
}

// CLI 入口
const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  try {
    const res = runColdBackup({
      stateDir: args['state-dir'] || process.env.STATE_DIR || path.resolve(process.cwd(), 'state'),
      outDir: args['out-dir'] || '',
      ledgerDir: args['ledger-dir'] || '',
      keep: args.keep ? Number(args.keep) : 14,
    });
    console.log(JSON.stringify(res, null, 2));
  } catch (err) {
    console.error(`[backup-memory] FAIL: ${err?.message || err}`);
    process.exitCode = 1;
  }
}
