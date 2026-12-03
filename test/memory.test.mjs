import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createMemoryStore } from '../server/memory.js';

function session(id = 's_memory') {
  const events = [];
  for (let i = 0; i < 21; i++) {
    events.push({ id: `u${i}`, ts: i * 3 + 1, type: 'user', text: `下一步完成工作 ${i}` });
    events.push({ id: `a${i}`, ts: i * 3 + 2, type: 'text', text: `決定固定 digest ${'a'.repeat(64)}，token=secret-${i}` });
    events.push({ id: `e${i}`, ts: i * 3 + 3, type: 'turn_end' });
  }
  return {
    id,
    title: 'Memory test',
    status: 'idle',
    cwd: '/tmp/project',
    events,
    meta: { model: 'kimi-code-api/k3', context: { used: 190000, size: 262144 }, todos: [{ title: 'verify', status: 'pending' }] },
  };
}

test('durable memory writes an immutable hash chain and local retrieval index', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = createMemoryStore(dir);
  const s = session();

  const first = await memory.checkpoint(s, { reason: 'test', force: true });
  assert.match(first.checkpoint_sha256, /^[a-f0-9]{64}$/);
  assert.ok(fs.existsSync(first.file));
  assert.equal(fs.statSync(first.file).mode & 0o777, 0o600);
  const firstBody = JSON.parse(fs.readFileSync(first.file, 'utf8'));
  assert.equal(firstBody.previous_checkpoint_sha256, null);
  assert.equal(firstBody.turn_count, 21);

  s.events.push({ id: 'u-next', ts: 1000, type: 'user', text: '新的下一步' }, { id: 'e-next', ts: 1001, type: 'turn_end' });
  const second = await memory.checkpoint(s, { reason: 'manual', force: true });
  const secondBody = JSON.parse(fs.readFileSync(second.file, 'utf8'));
  assert.equal(secondBody.previous_checkpoint_sha256, first.checkpoint_sha256);
  assert.notEqual(second.file, first.file);

  const latest = memory.latest(s.id);
  assert.equal(latest.checkpoint.checkpoint_sha256, second.checkpoint_sha256);
  assert.match(latest.handoff, /Current goal/);
  const retrievalFile = second.file.replace(/\.json$/, '.retrieval.json');
  const retrieval = JSON.parse(fs.readFileSync(retrievalFile, 'utf8'));
  assert.equal(retrieval.method, 'hashed-term-vector-v1');
  assert.ok(retrieval.chunks.length > 0);
  assert.ok(retrieval.chunks.every((chunk) => !chunk.text.includes('secret-')));
});

test('policy skips redundant checkpoints until its interval is due', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-hub-memory-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const memory = createMemoryStore(dir);
  const s = session('s_policy');
  s.meta.context = { used: 1000, size: 262144 };
  const first = await memory.checkpoint(s);
  const again = await memory.checkpoint(s);
  assert.equal(again.checkpoint_sha256, first.checkpoint_sha256);
});
