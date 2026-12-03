// Durable, local-only conversation memory.
//
// Raw conversations remain the source of truth. Checkpoints are immutable,
// hash-chained, provenance-carrying projections that make long conversations
// resumable without putting the entire transcript back in the model window.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MEMORY_POLICY = Object.freeze({
  checkpointEveryTurns: 20,
  highContextRatio: 0.7,
  highContextEveryTurns: 5,
  recentTurns: 12,
  retrievalDimensions: 256,
  maxChunkChars: 1600,
});

const active = new Map();
const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');
const json = (value) => JSON.stringify(value, null, 2) + '\n';
const safeId = (value) => String(value || '').replace(/[^A-Za-z0-9._-]/g, '_');

function atomicWrite(file, content, mode = 0o600) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, mode);
}

function exclusiveWrite(file, content, mode = 0o600) {
  const fd = fs.openSync(file, 'wx', mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', resolve);
  });
  return hash.digest('hex');
}

function textOf(event) {
  if (!['user', 'text', 'info', 'error', 'thinking'].includes(event?.type)) return '';
  return typeof event.text === 'string' ? event.text.trim() : '';
}

function redact(text) {
  return String(text || '')
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~-]+/gi, '$1<redacted>')
    .replace(/\b(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, '$1…')
    .replace(/((?:api[_-]?key|token|password|secret|authorization)\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1<redacted>');
}

function preview(text, limit = MEMORY_POLICY.maxChunkChars) {
  const clean = redact(text).replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function terms(text) {
  return (String(text).toLowerCase().match(/[\p{L}\p{N}_./:-]{2,}/gu) || []).slice(0, 4000);
}

function termVector(text) {
  const counts = new Map();
  for (const term of terms(text)) {
    const digest = crypto.createHash('sha256').update(term).digest();
    const index = digest.readUInt32BE(0) % MEMORY_POLICY.retrievalDimensions;
    counts.set(index, (counts.get(index) || 0) + 1);
  }
  const norm = Math.sqrt([...counts.values()].reduce((sum, value) => sum + value * value, 0)) || 1;
  return Object.fromEntries([...counts].sort((a, b) => a[0] - b[0]).map(([index, value]) => [index, Number((value / norm).toFixed(6))]));
}

function recentConversation(events) {
  const messages = events.filter((event) => ['user', 'text'].includes(event.type) && textOf(event));
  return messages.slice(-MEMORY_POLICY.recentTurns * 2).map((event) => ({
    event_id: event.id || null,
    ts: event.ts || null,
    role: event.type === 'user' ? 'user' : 'assistant',
    text: preview(event.text),
    source_sha256: sha256(event.text),
  }));
}

function exactReferences(events) {
  const found = new Map();
  const patterns = [
    ['sha256', /\b[a-f0-9]{64}\b/gi],
    ['commit', /\b[a-f0-9]{7,12}\b/gi],
    ['url', /https?:\/\/[^\s<>)"']+/gi],
    ['path', /(?:\/Users\/|\/var\/|\/private\/|pilots\/|data\/)[^\s<>)"']+/g],
  ];
  for (const event of events) {
    const text = textOf(event);
    if (!text) continue;
    for (const [kind, pattern] of patterns) {
      for (const match of text.matchAll(pattern)) {
        const value = match[0].replace(/[.,;:]+$/, '');
        const key = `${kind}:${value}`;
        if (!found.has(key)) found.set(key, { kind, value, event_id: event.id || null, ts: event.ts || null });
      }
    }
  }
  return [...found.values()].slice(-300);
}

function candidates(events, pattern, limit = 80) {
  const out = [];
  for (const event of events) {
    const text = textOf(event);
    if (!text || !pattern.test(text)) continue;
    pattern.lastIndex = 0;
    out.push({ event_id: event.id || null, ts: event.ts || null, text: preview(text, 800) });
  }
  return out.slice(-limit);
}

function retrievalChunks(events) {
  return events
    .filter((event) => ['user', 'text', 'info', 'error'].includes(event.type) && textOf(event))
    .map((event, index) => {
      const text = preview(event.text);
      return {
        chunk_id: event.id || `event-${index}`,
        event_id: event.id || null,
        ts: event.ts || null,
        role: event.type === 'user' ? 'user' : event.type === 'text' ? 'assistant' : event.type,
        text,
        source_sha256: sha256(event.text),
        vector: termVector(text),
      };
    });
}

function markdown(checkpoint) {
  const state = checkpoint.state;
  const lines = [
    '# Agent Hub durable memory',
    '',
    `- Session: \`${checkpoint.session.id}\` (${checkpoint.session.title})`,
    `- Checkpoint: \`${checkpoint.checkpoint_id}\``,
    `- Checkpoint SHA-256: \`${checkpoint.checkpoint_sha256}\``,
    `- Reason: \`${checkpoint.reason}\``,
    `- Context: ${checkpoint.context.used ?? 'unknown'} / ${checkpoint.context.size ?? 'unknown'} (${checkpoint.context.ratio == null ? 'unknown' : `${Math.round(checkpoint.context.ratio * 100)}%`})`,
    `- Source events SHA-256: \`${checkpoint.sources.events_sha256}\``,
    '',
    '## Current goal',
    '',
    state.goal?.objective ? `${state.goal.objective} (${state.goal.status || 'unknown'})` : 'No explicit goal recorded.',
    '',
    '## Current state',
    '',
    `- Session status: ${checkpoint.session.status}`,
    `- Model: ${checkpoint.session.model || 'unknown'}`,
    `- Working directory: ${checkpoint.session.cwd || 'unknown'}`,
    `- Turn count: ${checkpoint.turn_count}`,
    '',
    '## Todos',
    '',
    ...(state.todos.length ? state.todos.map((todo) => `- [${todo.status === 'done' ? 'x' : ' '}] ${todo.title || todo.text || JSON.stringify(todo)}`) : ['- No structured todos recorded.']),
    '',
    '## Recent conversation (extractive, provenance-preserving)',
    '',
    ...state.recent.map((item) => `- **${item.role}** (${item.event_id || 'no-id'}): ${item.text}`),
    '',
    '## Exact references',
    '',
    ...state.references.map((item) => `- ${item.kind}: \`${item.value}\` (event ${item.event_id || 'unknown'})`),
    '',
    '## Decision candidates',
    '',
    'These are extractive candidates, not automatically promoted facts.',
    '',
    ...state.decision_candidates.map((item) => `- ${item.text} (event ${item.event_id || 'unknown'})`),
    '',
    '## Open-item candidates',
    '',
    'These are extractive candidates and require human/model verification.',
    '',
    ...state.open_item_candidates.map((item) => `- ${item.text} (event ${item.event_id || 'unknown'})`),
    '',
  ];
  return lines.join('\n');
}

function readLatest(memoryDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(memoryDir, 'latest.json'), 'utf8'));
  } catch {
    return null;
  }
}

function due(session, latest, force) {
  if (force) return true;
  const turns = (session.events || []).filter((event) => event.type === 'turn_end').length;
  if (!turns) return false;
  if (!latest) return true;
  const delta = turns - Number(latest.turn_count || 0);
  const context = session.meta?.context || {};
  const ratio = context.size ? context.used / context.size : 0;
  const compactedAfter = (session.events || []).some((event) => event.ts > (latest.created_at_ms || 0) && event.type === 'info' && /已壓縮對話/.test(event.text || ''));
  return delta >= MEMORY_POLICY.checkpointEveryTurns || (ratio >= MEMORY_POLICY.highContextRatio && delta >= MEMORY_POLICY.highContextEveryTurns) || compactedAfter;
}

async function rawJournal(session) {
  if (!session.kimiSessionId) return null;
  const home = path.join(os.homedir(), '.kimi-code');
  const sessionName = safeId(session.kimiSessionId);
  const candidates = [];
  try {
    for (const workspace of fs.readdirSync(path.join(home, 'sessions'))) {
      candidates.push(path.join(home, 'sessions', workspace, sessionName, 'agents', 'main', 'wire.jsonl'));
    }
  } catch {}
  // Kimi Code versions before the per-workspace wire journal used this file.
  candidates.push(path.join(home, 'server', 'events', `${sessionName}.jsonl`));
  try {
    const file = candidates
      .filter((candidate) => fs.existsSync(candidate))
      .map((candidate) => ({ candidate, stat: fs.statSync(candidate) }))
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || b.stat.size - a.stat.size)[0]?.candidate;
    if (!file) throw new Error('journal not found');
    const stat = fs.statSync(file);
    return { path: file, bytes: stat.size, mtime_ms: Math.trunc(stat.mtimeMs), sha256: await hashFile(file) };
  } catch {
    return { path: null, available: false };
  }
}

export function createMemoryStore(dataDir) {
  const root = path.join(dataDir, 'memory');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });

  async function run(session, { force = false, reason = 'policy' } = {}) {
    const memoryDir = path.join(root, safeId(session.id));
    const checkpointsDir = path.join(memoryDir, 'checkpoints');
    fs.mkdirSync(checkpointsDir, { recursive: true, mode: 0o700 });
    const latest = readLatest(memoryDir);
    if (!due(session, latest, force)) return latest;

    const events = session.events || [];
    const turnCount = events.filter((event) => event.type === 'turn_end').length;
    const context = session.meta?.context || {};
    const ratio = context.size ? Number((context.used / context.size).toFixed(6)) : null;
    const createdAt = Date.now();
    const checkpointId = `cp-${String(turnCount).padStart(6, '0')}-${createdAt}`;
    const journal = await rawJournal(session);
    const eventSource = JSON.stringify(events);
    const checkpoint = {
      schema: 'agent-hub-durable-memory-v1',
      checkpoint_id: checkpointId,
      created_at: new Date(createdAt).toISOString(),
      created_at_ms: createdAt,
      reason,
      policy: MEMORY_POLICY,
      previous_checkpoint_sha256: latest?.checkpoint_sha256 || null,
      session: {
        id: session.id,
        kimi_session_id: session.kimiSessionId || null,
        title: session.title || '',
        status: session.status || '',
        cwd: session.cwd || '',
        model: session.meta?.model || '',
      },
      turn_count: turnCount,
      event_count: events.length,
      context: { used: context.used ?? null, size: context.size ?? null, ratio },
      sources: {
        events_sha256: sha256(eventSource),
        events_last_id: events.at(-1)?.id || null,
        events_last_ts: events.at(-1)?.ts || null,
        raw_journal: journal,
      },
      state: {
        goal: session.meta?.goal || null,
        todos: Array.isArray(session.meta?.todos) ? session.meta.todos : [],
        recent: recentConversation(events),
        references: exactReferences(events),
        decision_candidates: candidates(events, /(?:決定|選擇|改成|固定|禁止|不得|結論|verdict|approved|ready)/gi),
        open_item_candidates: candidates(events, /(?:下一步|尚未|未完成|待辦|需要|blocked|gap|風險|問題)/gi),
      },
    };
    checkpoint.checkpoint_sha256 = sha256(JSON.stringify(checkpoint));
    const checkpointFile = path.join(checkpointsDir, `${checkpointId}.json`);
    exclusiveWrite(checkpointFile, json(checkpoint));

    const retrieval = {
      schema: 'agent-hub-local-retrieval-v1',
      checkpoint_id: checkpointId,
      checkpoint_sha256: checkpoint.checkpoint_sha256,
      method: 'hashed-term-vector-v1',
      dimensions: MEMORY_POLICY.retrievalDimensions,
      chunks: retrievalChunks(events),
    };
    exclusiveWrite(path.join(checkpointsDir, `${checkpointId}.retrieval.json`), json(retrieval));
    const current = { checkpoint_id: checkpointId, checkpoint_sha256: checkpoint.checkpoint_sha256, created_at_ms: createdAt, turn_count: turnCount, file: checkpointFile };
    atomicWrite(path.join(memoryDir, 'latest.json'), json(current));
    atomicWrite(path.join(memoryDir, 'PROJECT_STATE.md'), markdown(checkpoint));
    atomicWrite(path.join(memoryDir, 'HANDOFF_CONTEXT.md'), markdown(checkpoint));
    atomicWrite(path.join(memoryDir, 'DECISIONS.md'), ['# Decision candidates', '', 'Extracted from the immutable checkpoint; verify before treating as authoritative.', '', ...checkpoint.state.decision_candidates.map((item) => `- ${item.text} (event ${item.event_id || 'unknown'})`), ''].join('\n'));
    atomicWrite(path.join(memoryDir, 'TODO.md'), ['# Open items', '', ...checkpoint.state.todos.map((todo) => `- [${todo.status === 'done' ? 'x' : ' '}] ${todo.title || todo.text || JSON.stringify(todo)}`), '', '## Extractive candidates', '', ...checkpoint.state.open_item_candidates.map((item) => `- ${item.text} (event ${item.event_id || 'unknown'})`), ''].join('\n'));
    return current;
  }

  function checkpoint(session, options = {}) {
    const previous = active.get(session.id) || Promise.resolve();
    const next = previous.catch(() => {}).then(() => run(session, options));
    active.set(session.id, next);
    return next.finally(() => {
      if (active.get(session.id) === next) active.delete(session.id);
    });
  }

  function latest(sessionId) {
    const memoryDir = path.join(root, safeId(sessionId));
    const pointer = readLatest(memoryDir);
    if (!pointer) return null;
    try {
      return { ...pointer, checkpoint: JSON.parse(fs.readFileSync(pointer.file, 'utf8')), handoff: fs.readFileSync(path.join(memoryDir, 'HANDOFF_CONTEXT.md'), 'utf8') };
    } catch {
      return pointer;
    }
  }

  return { checkpoint, latest, root };
}
