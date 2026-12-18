// Zero-dependency Markdown memory indexer & FTS5 full-text search (node:sqlite) for Personal Hub.
// Indexes Markdown memory files across registered agents' homeDirs (notes.md, docs/**/*.md,
// mandate.md, rules.md, handoff.md — never state.json) plus optional extra directories.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, join, relative, resolve } from 'node:path';
import { loadDatabaseSync } from './store.mjs';

const SCHEMA_VERSION = 1;
const ROOT_MEMORY_FILES = ['notes.md', 'mandate.md', 'rules.md', 'handoff.md'];
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_FILES = 5000;
const MAX_WALK_DEPTH = 12;
const DEFAULT_OVERSIZED_NOTES_LINES = 300;
const SKIP_DIR_NAMES = new Set(['node_modules', '.git', '.hg', '.svn', '__pycache__', 'dist', 'build']);

function enforceFileMode(filePath, mode = 0o600) {
  if (!filePath || !existsSync(filePath)) return;
  try {
    chmodSync(filePath, mode);
  } catch {}
}

function enforceDbPermissions(dbPath) {
  enforceFileMode(dbPath, 0o600);
  enforceFileMode(`${dbPath}-wal`, 0o600);
  enforceFileMode(`${dbPath}-shm`, 0o600);
}

export function expandUserPath(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/')) return join(homedir(), s.slice(2));
  return s;
}

export function parseMemoryDirs(input) {
  const rawList = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (item !== undefined && item !== null && String(item).trim()) {
        rawList.push(String(item).trim());
      }
    }
  } else if (typeof input === 'string' && input.trim()) {
    // Support OS path delimiter (':' on POSIX, ';' on Windows)
    for (const part of input.split(delimiter)) {
      if (part.trim()) rawList.push(part.trim());
    }
  }
  const seen = new Set();
  const resolved = [];
  for (const raw of rawList) {
    const abs = resolve(expandUserPath(raw));
    if (!seen.has(abs)) {
      seen.add(abs);
      resolved.push(abs);
    }
  }
  return resolved;
}

function normalizeAgentSlug(name) {
  return String(name || '').trim().replace(/^@+/, '').toLowerCase();
}

function normalizeTagToken(raw) {
  return String(raw || '')
    .trim()
    .replace(/^#+/, '')
    .replace(/^["'`]+|["'`]+$/g, '')
    .toLowerCase();
}

/**
 * Parse YAML-like frontmatter at the top of a Markdown file (if present).
 * Returns { startBodyIndex, title, tags } where startBodyIndex is 0-based line index.
 */
function parseFrontmatter(lines) {
  if (!lines.length || lines[0].trim() !== '---') {
    return { startBodyIndex: 0, title: '', tags: [] };
  }
  let endIdx = -1;
  for (let i = 1; i < Math.min(lines.length, 80); i++) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) {
    return { startBodyIndex: 0, title: '', tags: [] };
  }

  let title = '';
  const tags = [];
  let inTagsList = false;
  for (let i = 1; i < endIdx; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (inTagsList) {
      const mItem = trimmed.match(/^-\s+(.+)$/);
      if (mItem) {
        const tok = normalizeTagToken(mItem[1]);
        if (tok) tags.push(tok);
        continue;
      }
      inTagsList = false;
    }
    const mTitle = trimmed.match(/^title\s*:\s*(.+)$/i);
    if (mTitle) {
      title = mTitle[1].trim().replace(/^["']|["']$/g, '');
      continue;
    }
    const mTags = trimmed.match(/^tags\s*:\s*(.*)$/i);
    if (mTags) {
      const rest = mTags[1].trim();
      if (!rest) {
        inTagsList = true;
      } else if (rest.startsWith('[') && rest.endsWith(']')) {
        for (const p of rest.slice(1, -1).split(',')) {
          const tok = normalizeTagToken(p);
          if (tok) tags.push(tok);
        }
      } else {
        for (const p of rest.split(',')) {
          const tok = normalizeTagToken(p);
          if (tok) tags.push(tok);
        }
      }
    }
  }

  return { startBodyIndex: endIdx + 1, title, tags };
}

function extractInlineTags(text, baseTags = []) {
  const set = new Set(baseTags);
  const lines = String(text || '').split('\n');
  let inFence = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const mTagsLine = trimmed.match(/^(?:\*\*|__)?tags(?:\*\*|__)?\s*:\s*(.+)$/i);
    if (mTagsLine) {
      for (const part of mTagsLine[1].split(/[,\s]+/)) {
        const tok = normalizeTagToken(part);
        if (tok && /^[a-z0-9][a-z0-9._/-]{0,40}$/.test(tok)) set.add(tok);
      }
    }
    // Inline #tag tokens preceded by start-of-line or whitespace (skip hex colors and headings)
    const tagRe = /(?:^|[\s(])#([a-zA-Z][a-zA-Z0-9_-]{1,32})\b/g;
    let m;
    while ((m = tagRe.exec(line)) !== null) {
      const tok = m[1].toLowerCase();
      if (!/^[0-9a-f]{3,8}$/.test(tok)) set.add(tok);
    }
  }
  return [...set];
}

/**
 * Parse Markdown text into heading-scoped sections with 1-based line ranges,
 * hierarchical headingPath breadcrumbs, tags, and byte lengths.
 */
export function parseMarkdownSections(content) {
  const normalized = String(content ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  // Drop a single trailing empty element produced by a trailing newline when counting lines
  const lineCount = normalized.length === 0 ? 0 : (normalized.endsWith('\n') ? lines.length - 1 : lines.length);
  if (lineCount === 0) {
    return { lineCount: 0, sections: [] };
  }

  const workLines = lines.slice(0, lineCount);
  const fm = parseFrontmatter(workLines);
  const sections = [];
  const headingStack = [];

  let current = {
    level: 0,
    heading: fm.title || '(intro)',
    headingPath: fm.title || '(intro)',
    startLine: fm.startBodyIndex + 1,
    lines: [],
    isIntro: true,
  };

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const flushSection = (endLine) => {
    const rawBody = current.lines.join('\n').trim();
    if (current.isIntro && !rawBody) return;
    const body = rawBody;
    const tags = extractInlineTags(body, fm.tags);
    sections.push({
      level: current.level,
      heading: current.heading,
      headingPath: current.headingPath,
      tags,
      body,
      startLine: current.startLine,
      endLine: Math.max(current.startLine, endLine),
      bytes: Buffer.byteLength(body, 'utf8'),
    });
  };

  for (let i = fm.startBodyIndex; i < workLines.length; i++) {
    const line = workLines[i];
    const lineNum = i + 1;
    const trimmed = line.trim();

    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0];
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed === marker) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      current.lines.push(line);
      continue;
    }

    if (!inFence) {
      const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (headingMatch) {
        flushSection(lineNum - 1);
        const level = headingMatch[1].length;
        const text = headingMatch[2].trim();
        while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
          headingStack.pop();
        }
        headingStack.push({ level, text });
        const headingPath = headingStack.map((h) => h.text).join(' > ');
        current = {
          level,
          heading: text,
          headingPath,
          startLine: lineNum,
          lines: [],
          isIntro: false,
        };
        continue;
      }
    }

    current.lines.push(line);
  }

  flushSection(workLines.length);
  return { lineCount, sections };
}

const FTS_BOOLEAN_OPERATORS = new Set(['OR', 'AND', 'NOT']);

/**
 * Convert an arbitrary user query into a crash-proof SQLite FTS5 MATCH expression.
 * Preserves explicit uppercase boolean operators (OR / AND / NOT) without ever
 * quoting them as literal search terms.
 * Returns { terms, exprQuery, hasExplicitOperator, andQuery, orQuery } or null if no searchable tokens exist.
 */
export function buildSafeFtsQuery(rawQuery) {
  const s = String(rawQuery ?? '').trim();
  if (!s) return null;

  const parsedParts = [];
  // Extract double-quoted phrases (literal) or whitespace-delimited tokens
  const tokenRe = /"([^"]+)"|(\S+)/g;
  let m;
  while ((m = tokenRe.exec(s)) !== null) {
    const isQuoted = m[1] !== undefined;
    const rawPiece = (m[1] ?? m[2] ?? '').trim();
    if (!rawPiece) continue;

    if (!isQuoted) {
      const strippedOp = rawPiece.replace(/^[()]+|[()]+$/g, '');
      if (FTS_BOOLEAN_OPERATORS.has(strippedOp)) {
        parsedParts.push({ type: 'op', value: strippedOp });
        continue;
      }
    }

    // Strip stray quotes and outer grouping parens (on unquoted tokens) so FTS5 never gets syntax errors
    const ungrouped = isQuoted ? rawPiece : rawPiece.replace(/^[()]+|[()]+$/g, '');
    const cleaned = ungrouped.replace(/"+/g, ' ').trim();
    if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) continue;
    parsedParts.push({ type: 'term', value: cleaned });
  }

  // Build valid, crash-proof FTS5 expression while collecting unique searchable terms (max 24)
  const exprTokens = [];
  const terms = [];
  const seenTerms = new Set();
  let pendingOp = null;
  let hasExplicitOperator = false;

  for (const part of parsedParts) {
    if (part.type === 'op') {
      // Binary operators only apply after at least one term; keep latest if consecutive ops appear
      if (exprTokens.length > 0) {
        pendingOp = part.value;
      }
      continue;
    }

    if (terms.length >= 24 && !seenTerms.has(part.value.toLowerCase())) {
      continue;
    }

    const low = part.value.toLowerCase();
    if (!seenTerms.has(low)) {
      seenTerms.add(low);
      terms.push(part.value);
    }

    const quotedTerm = `"${part.value.replace(/"/g, '""')}"`;
    if (pendingOp && exprTokens.length > 0) {
      exprTokens.push(pendingOp);
      hasExplicitOperator = true;
      pendingOp = null;
    }
    exprTokens.push(quotedTerm);
  }

  if (!terms.length) return null;
  const quoted = terms.map((t) => `"${t.replace(/"/g, '""')}"`);
  const andQuery = quoted.join(' ');
  const orQuery = quoted.join(' OR ');
  const exprQuery = hasExplicitOperator ? exprTokens.join(' ') : andQuery;
  return {
    terms,
    exprQuery,
    hasExplicitOperator,
    andQuery,
    orQuery,
  };
}

function walkMarkdownDir(rootDir, { agent = '', relPrefix = '', visitedDirs = new Set(), out = [], depth = 0 } = {}) {
  if (depth > MAX_WALK_DEPTH || out.length >= MAX_WALK_FILES) return out;
  let absRoot;
  try {
    absRoot = resolve(rootDir);
  } catch {
    return out;
  }
  if (visitedDirs.has(absRoot)) return out;
  visitedDirs.add(absRoot);

  let entries;
  try {
    entries = readdirSync(absRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const ent of entries) {
    if (out.length >= MAX_WALK_FILES) break;
    const name = ent.name;
    if (!name || name.startsWith('.') || SKIP_DIR_NAMES.has(name)) continue;
    const full = join(absRoot, name);
    if (ent.isDirectory()) {
      walkMarkdownDir(full, {
        agent,
        relPrefix: relPrefix ? `${relPrefix}/${name}` : name,
        visitedDirs,
        out,
        depth: depth + 1,
      });
    } else if (ent.isFile() && name.toLowerCase().endsWith('.md')) {
      try {
        const st = statSync(full);
        if (st.size <= MAX_FILE_BYTES) {
          out.push({
            absPath: full,
            agent,
            relPath: relPrefix ? `${relPrefix}/${name}` : name,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        }
      } catch {}
    }
  }
  return out;
}

function collectAgentHomeFiles(homeDir, agentName) {
  const absHome = resolve(expandUserPath(homeDir));
  if (!existsSync(absHome)) return [];
  const files = [];
  for (const filename of ROOT_MEMORY_FILES) {
    const full = join(absHome, filename);
    if (!existsSync(full)) continue;
    try {
      const st = statSync(full);
      if (st.isFile() && st.size <= MAX_FILE_BYTES) {
        files.push({
          absPath: full,
          agent: agentName,
          relPath: filename,
          mtimeMs: st.mtimeMs,
          size: st.size,
        });
      }
    } catch {}
  }
  const docsDir = join(absHome, 'docs');
  if (existsSync(docsDir)) {
    try {
      if (statSync(docsDir).isDirectory()) {
        walkMarkdownDir(docsDir, { agent: agentName, relPrefix: 'docs', out: files });
      }
    } catch {}
  }
  return files;
}

export function createMemoryIndex({
  dataDir,
  getAgents = () => [],
  extraDirs = [],
} = {}) {
  if (!dataDir) throw new Error('dataDir is required for createMemoryIndex');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, 'memory-index.db');

  let db = null;

  function ensureDb() {
    if (db) return db;
    const DatabaseSync = loadDatabaseSync();
    db = new DatabaseSync(dbPath);
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');

    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    const verRow = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    const currentVer = verRow ? Number(verRow.value) : 0;
    if (currentVer !== SCHEMA_VERSION) {
      db.exec(`
        DROP TRIGGER IF EXISTS memory_sections_ai;
        DROP TRIGGER IF EXISTS memory_sections_ad;
        DROP TRIGGER IF EXISTS memory_sections_au;
        DROP TABLE IF EXISTS memory_fts;
        DROP TABLE IF EXISTS memory_sections;
        DROP TABLE IF EXISTS memory_files;
      `);
    }

    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_files (
        abs_path TEXT PRIMARY KEY,
        agent TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL,
        line_count INTEGER NOT NULL,
        section_count INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_files_agent ON memory_files(agent);

      CREATE TABLE IF NOT EXISTS memory_sections (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        abs_path TEXT NOT NULL REFERENCES memory_files(abs_path) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        heading TEXT NOT NULL,
        heading_path TEXT NOT NULL,
        level INTEGER NOT NULL,
        tags TEXT NOT NULL,
        body TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        bytes INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memory_sections_path ON memory_sections(abs_path, start_line);
      CREATE INDEX IF NOT EXISTS idx_memory_sections_agent ON memory_sections(agent);

      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        heading_path,
        heading,
        tags,
        body,
        content='memory_sections',
        content_rowid='id',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS memory_sections_ai AFTER INSERT ON memory_sections BEGIN
        INSERT INTO memory_fts(rowid, heading_path, heading, tags, body)
        VALUES (new.id, new.heading_path, new.heading, new.tags, new.body);
      END;

      CREATE TRIGGER IF NOT EXISTS memory_sections_ad AFTER DELETE ON memory_sections BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, heading_path, heading, tags, body)
        VALUES ('delete', old.id, old.heading_path, old.heading, old.tags, old.body);
      END;

      CREATE TRIGGER IF NOT EXISTS memory_sections_au AFTER UPDATE ON memory_sections BEGIN
        INSERT INTO memory_fts(memory_fts, rowid, heading_path, heading, tags, body)
        VALUES ('delete', old.id, old.heading_path, old.heading, old.tags, old.body);
        INSERT INTO memory_fts(rowid, heading_path, heading, tags, body)
        VALUES (new.id, new.heading_path, new.heading, new.tags, new.body);
      END;
    `);

    db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(
      'schema_version',
      String(SCHEMA_VERSION)
    );
    enforceDbPermissions(dbPath);
    return db;
  }

  function resolveTargets({ agents, agent = '', dirs = [] } = {}) {
    const agentFilter = normalizeAgentSlug(agent);
    const agentList = Array.isArray(agents) ? agents : (getAgents() || []);
    const byAbsPath = new Map();

    // 1. Registered agents' homeDirs
    const agentDirsSeen = new Set();
    for (const a of agentList) {
      if (!a || !a.homeDir) continue;
      const slug = normalizeAgentSlug(a.name);
      if (agentFilter && slug !== agentFilter) continue;
      const absHome = resolve(expandUserPath(a.homeDir));
      agentDirsSeen.add(absHome);
      for (const f of collectAgentHomeFiles(absHome, a.name || slug)) {
        if (!byAbsPath.has(f.absPath)) byAbsPath.set(f.absPath, f);
      }
    }

    // 2. Also include canonical <dataDir>/agents/<slug>/ folders on disk if not already in agentList
    const agentsRoot = join(dataDir, 'agents');
    if (existsSync(agentsRoot)) {
      try {
        for (const ent of readdirSync(agentsRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
          const slug = normalizeAgentSlug(ent.name);
          if (agentFilter && slug !== agentFilter) continue;
          const absHome = resolve(join(agentsRoot, ent.name));
          if (agentDirsSeen.has(absHome)) continue;
          agentDirsSeen.add(absHome);
          for (const f of collectAgentHomeFiles(absHome, ent.name)) {
            if (!byAbsPath.has(f.absPath)) byAbsPath.set(f.absPath, f);
          }
        }
      } catch {}
    }

    // 3. Optional extra directories (env + config + per-call dirs)
    const envDirs = parseMemoryDirs(process.env.PERSONAL_HUB_MEMORY_DIRS || '');
    const configDirs = parseMemoryDirs(extraDirs);
    const callDirs = parseMemoryDirs(dirs);
    const mergedExtraDirs = [];
    const seenExtra = new Set();
    for (const d of [...envDirs, ...configDirs, ...callDirs]) {
      if (!seenExtra.has(d)) {
        seenExtra.add(d);
        mergedExtraDirs.push(d);
      }
    }

    // If an explicit agent filter is set and caller did NOT explicitly pass callDirs, skip extraDirs
    const dirsToScan = agentFilter && !callDirs.length ? [] : mergedExtraDirs;
    for (const dir of dirsToScan) {
      if (!existsSync(dir)) continue;
      const label = dirsToScan.length > 1 ? basename(dir) : '';
      const walked = walkMarkdownDir(dir, { agent: '', relPrefix: label });
      for (const f of walked) {
        if (!byAbsPath.has(f.absPath)) byAbsPath.set(f.absPath, f);
      }
    }

    return [...byAbsPath.values()];
  }

  function syncScope({ agents, agent = '', dirs = [] } = {}) {
    const startMs = Date.now();
    const conn = ensureDb();
    const targets = resolveTargets({ agents, agent, dirs });
    const targetPaths = new Set(targets.map((t) => t.absPath));

    const existingRows = conn
      .prepare('SELECT abs_path, agent, rel_path, mtime_ms, size FROM memory_files')
      .all();
    const existingByPath = new Map(existingRows.map((r) => [r.abs_path, r]));

    const toIndex = [];
    let unchanged = 0;
    for (const t of targets) {
      const prev = existingByPath.get(t.absPath);
      if (
        prev &&
        prev.mtime_ms === t.mtimeMs &&
        prev.size === t.size &&
        prev.agent === t.agent &&
        prev.rel_path === t.relPath
      ) {
        unchanged += 1;
      } else {
        toIndex.push({ target: t, isUpdate: Boolean(prev) });
      }
    }

    // Remove deleted files from disk (or files in an unfiltered sync that disappeared)
    const toRemove = [];
    for (const row of existingRows) {
      if (!targetPaths.has(row.abs_path)) {
        // Only prune missing files from DB when actually absent on disk OR when doing a full (unfiltered) sync
        if (!existsSync(row.abs_path) || (!agent && !parseMemoryDirs(dirs).length)) {
          toRemove.push(row.abs_path);
        }
      }
    }

    let added = 0;
    let updated = 0;
    let removed = 0;

    if (toIndex.length || toRemove.length) {
      const delFile = conn.prepare('DELETE FROM memory_files WHERE abs_path = ?');
      const insFile = conn.prepare(`
        INSERT INTO memory_files(abs_path, agent, rel_path, mtime_ms, size, line_count, section_count, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insSec = conn.prepare(`
        INSERT INTO memory_sections(abs_path, agent, rel_path, heading, heading_path, level, tags, body, start_line, end_line, bytes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const now = Date.now();
      conn.exec('BEGIN IMMEDIATE');
      try {
        for (const p of toRemove) {
          delFile.run(p);
          removed += 1;
        }
        for (const { target, isUpdate } of toIndex) {
          let text = '';
          try {
            text = readFileSync(target.absPath, 'utf8');
          } catch {
            if (isUpdate) {
              delFile.run(target.absPath);
              removed += 1;
            }
            continue;
          }
          const parsed = parseMarkdownSections(text);
          if (isUpdate) delFile.run(target.absPath);
          insFile.run(
            target.absPath,
            target.agent,
            target.relPath,
            target.mtimeMs,
            target.size,
            parsed.lineCount,
            parsed.sections.length,
            now
          );
          for (const sec of parsed.sections) {
            insSec.run(
              target.absPath,
              target.agent,
              target.relPath,
              sec.heading,
              sec.headingPath,
              sec.level,
              sec.tags.join(' '),
              sec.body,
              sec.startLine,
              sec.endLine,
              sec.bytes
            );
          }
          if (isUpdate) updated += 1;
          else added += 1;
        }
        conn.exec('COMMIT');
      } catch (err) {
        try { conn.exec('ROLLBACK'); } catch {}
        throw err;
      }
      enforceDbPermissions(dbPath);
    }

    return {
      targets,
      targetPaths,
      stats: {
        scopedFiles: targets.length,
        added,
        updated,
        removed,
        unchanged,
        durationMs: Date.now() - startMs,
      },
    };
  }

  function search(query, { agents, agent = '', dirs = [], limit = 10, full = false } = {}) {
    const rawQuery = String(query ?? '').trim();
    if (!rawQuery) {
      return { ok: false, error: 'query is required for mode="search"' };
    }
    const fts = buildSafeFtsQuery(rawQuery);
    if (!fts) {
      return {
        ok: true,
        mode: 'search',
        query: rawQuery,
        ftsQuery: '',
        fallbackOr: false,
        count: 0,
        total: 0,
        results: [],
        sync: { scopedFiles: 0, added: 0, updated: 0, removed: 0, unchanged: 0, durationMs: 0 },
      };
    }

    const { targetPaths, stats: syncStats } = syncScope({ agents, agent, dirs });
    if (!targetPaths.size) {
      return {
        ok: true,
        mode: 'search',
        query: rawQuery,
        ftsQuery: fts.andQuery,
        fallbackOr: false,
        count: 0,
        total: 0,
        results: [],
        sync: syncStats,
      };
    }

    const conn = ensureDb();
    const maxResults = Math.min(50, Math.max(1, Number(limit) || 10));
    const allowedPaths = [...targetPaths];

    const runQuery = (matchExpr) => {
      // Fetch slightly more than limit to filter by allowedPaths cleanly when extra dirs exist
      const sql = `
        SELECT
          s.id,
          s.abs_path,
          s.agent,
          s.rel_path,
          s.heading,
          s.heading_path,
          s.level,
          s.tags,
          s.body,
          s.start_line,
          s.end_line,
          s.bytes,
          bm25(memory_fts, 3.0, 2.5, 2.0, 1.0) AS rank,
          snippet(memory_fts, 3, '[', ']', '…', 24) AS body_snippet,
          snippet(memory_fts, 0, '[', ']', '…', 12) AS heading_snippet
        FROM memory_fts
        JOIN memory_sections s ON s.id = memory_fts.rowid
        WHERE memory_fts MATCH ?
        ORDER BY rank ASC, s.abs_path ASC, s.start_line ASC
        LIMIT ?
      `;
      const rows = conn.prepare(sql).all(matchExpr, Math.max(maxResults * 6, 200));
      const allowedSet = new Set(allowedPaths);
      return rows.filter((r) => allowedSet.has(r.abs_path));
    };

    let matchedRows = [];
    let usedQuery = fts.exprQuery || fts.andQuery;
    let fallbackOr = false;
    try {
      matchedRows = runQuery(usedQuery);
      if (!matchedRows.length && !fts.hasExplicitOperator && fts.terms.length >= 2) {
        matchedRows = runQuery(fts.orQuery);
        usedQuery = fts.orQuery;
        fallbackOr = true;
      }
    } catch (err) {
      return { ok: false, error: `Memory search error: ${err?.message || err}` };
    }

    const sliced = matchedRows.slice(0, maxResults);
    const results = sliced.map((r) => {
      const snippet = (r.body_snippet && r.body_snippet.trim())
        ? r.body_snippet.trim()
        : (r.heading_snippet || r.heading_path || '').trim();
      const item = {
        agent: r.agent || null,
        relPath: r.rel_path,
        absPath: r.abs_path,
        heading: r.heading,
        headingPath: r.heading_path,
        level: r.level,
        tags: r.tags ? r.tags.split(' ').filter(Boolean) : [],
        startLine: r.start_line,
        endLine: r.end_line,
        bytes: r.bytes,
        score: Number((-Number(r.rank || 0)).toFixed(4)),
        snippet,
      };
      if (full) {
        item.body = r.body;
      }
      return item;
    });

    return {
      ok: true,
      mode: 'search',
      query: rawQuery,
      ftsQuery: usedQuery,
      fallbackOr,
      count: results.length,
      total: matchedRows.length,
      results,
      sync: syncStats,
    };
  }

  function outline({ agents, agent = '', path: pathFilter = '', dirs = [] } = {}) {
    const { targetPaths, stats: syncStats } = syncScope({ agents, agent, dirs });
    const conn = ensureDb();
    const pRaw = String(pathFilter || '').trim();
    const pAbs = pRaw ? resolve(expandUserPath(pRaw)) : '';

    const matchingPaths = [...targetPaths].filter((abs) => {
      if (!pRaw) return true;
      if (abs === pAbs) return true;
      const row = conn.prepare('SELECT rel_path FROM memory_files WHERE abs_path = ?').get(abs);
      if (!row) return false;
      const rel = row.rel_path;
      return rel === pRaw || rel.endsWith(`/${pRaw}`) || basename(abs) === pRaw;
    });

    const getFile = conn.prepare(
      'SELECT abs_path, agent, rel_path, line_count, size, section_count FROM memory_files WHERE abs_path = ?'
    );
    const getSections = conn.prepare(
      'SELECT heading, heading_path, level, tags, start_line, end_line, bytes FROM memory_sections WHERE abs_path = ? ORDER BY start_line ASC, id ASC'
    );

    const files = [];
    let totalSections = 0;
    for (const abs of matchingPaths.sort()) {
      const f = getFile.get(abs);
      if (!f) continue;
      const secs = getSections.all(abs).map((s) => ({
        heading: s.heading,
        headingPath: s.heading_path,
        level: s.level,
        tags: s.tags ? s.tags.split(' ').filter(Boolean) : [],
        startLine: s.start_line,
        endLine: s.end_line,
        bytes: s.bytes,
      }));
      totalSections += secs.length;
      files.push({
        agent: f.agent || null,
        relPath: f.rel_path,
        absPath: f.abs_path,
        lineCount: f.line_count,
        size: f.size,
        sections: secs,
      });
    }

    return {
      ok: true,
      mode: 'outline',
      fileCount: files.length,
      sectionCount: totalSections,
      files,
      sync: syncStats,
    };
  }

  function stats({ agents, agent = '', dirs = [], oversizedLines = DEFAULT_OVERSIZED_NOTES_LINES } = {}) {
    const { targetPaths, stats: syncStats } = syncScope({ agents, agent, dirs });
    const conn = ensureDb();
    const threshold = Math.max(50, Number(oversizedLines) || DEFAULT_OVERSIZED_NOTES_LINES);
    const getFile = conn.prepare(
      'SELECT abs_path, agent, rel_path, line_count, size, section_count FROM memory_files WHERE abs_path = ?'
    );

    const files = [];
    const byAgentMap = new Map();
    const advisories = [];
    let totalSections = 0;
    let totalLines = 0;
    let totalBytes = 0;

    for (const abs of [...targetPaths].sort()) {
      const f = getFile.get(abs);
      if (!f) continue;
      totalSections += f.section_count;
      totalLines += f.line_count;
      totalBytes += f.size;

      const key = f.agent || '(extra-dirs)';
      let agg = byAgentMap.get(key);
      if (!agg) {
        agg = { agent: f.agent || null, label: key, files: 0, sections: 0, lines: 0, bytes: 0 };
        byAgentMap.set(key, agg);
      }
      agg.files += 1;
      agg.sections += f.section_count;
      agg.lines += f.line_count;
      agg.bytes += f.size;

      files.push({
        agent: f.agent || null,
        relPath: f.rel_path,
        absPath: f.abs_path,
        lineCount: f.line_count,
        sectionCount: f.section_count,
        size: f.size,
      });

      if (basename(f.abs_path).toLowerCase() === 'notes.md' && f.line_count > threshold) {
        advisories.push({
          agent: f.agent || null,
          relPath: f.rel_path,
          absPath: f.abs_path,
          lineCount: f.line_count,
          threshold,
          recommendation: `notes.md has ${f.line_count} lines (> ${threshold}); consider splitting large topics into docs/<topic>.md.`,
        });
      }
    }

    const byAgent = [...byAgentMap.values()].sort((a, b) => a.label.localeCompare(b.label));
    return {
      ok: true,
      mode: 'stats',
      dbPath,
      totalFiles: files.length,
      totalSections,
      totalLines,
      totalBytes,
      byAgent,
      files,
      advisories,
      sync: syncStats,
    };
  }

  function close() {
    if (!db) return;
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {}
    try {
      db.close();
    } catch {}
    db = null;
  }

  return {
    dbPath,
    sync: syncScope,
    search,
    outline,
    stats,
    close,
  };
}
