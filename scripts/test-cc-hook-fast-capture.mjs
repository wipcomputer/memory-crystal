#!/usr/bin/env node
// Test: cc-hook fast-capture optimizations.
// Covers the incremental transcript scan (byte-offset high-water mark, including
// rotation/truncation), the memory-file mtime+size fast path, and the secret
// resolution order (env -> local key file -> op). NEVER calls the real `op`
// binary: the op fallback is always an injected fake, so there is no network and
// no 1Password popup. Run: node scripts/test-cc-hook-fast-capture.mjs
//
// Imports from dist/, so run `npm run build:local` (or a scoped tsup build) first.

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { extractMessages, memoryFileNeedsRead } from '../dist/cc-hook.js';
import { readLocalSecretFile, resolveSecret } from '../dist/core.js';

let passed = 0;
function ok(name) { passed++; console.log(`  ok  ${name}`); }

const tmp = mkdtempSync(join(tmpdir(), 'cc-hook-fast-'));
try {
  // ── extractMessages: incremental transcript scan ──
  const userLine = JSON.stringify({
    type: 'user',
    message: { role: 'user', content: 'This is a first user message, long enough to pass the filter.' },
    timestamp: '2026-07-04T00:00:00Z', sessionId: 's1',
  });
  const asstLine = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: 'This is an assistant reply, also long enough to be captured.' },
    timestamp: '2026-07-04T00:00:01Z', sessionId: 's1',
  });
  const asstLine2 = JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: 'A second appended assistant reply that is long enough too.' },
    timestamp: '2026-07-04T00:00:02Z', sessionId: 's1',
  });

  const tp = join(tmp, 'transcript.jsonl');

  // First run: offset 0 processes everything.
  writeFileSync(tp, userLine + '\n' + asstLine + '\n');
  const r1 = extractMessages(tp, 0);
  assert.equal(r1.messages.length, 2, 'first run should read all messages');
  ok('extractMessages: first run processes all');

  // Second run at the returned offset: nothing new.
  const r2 = extractMessages(tp, r1.newByteOffset);
  assert.equal(r2.messages.length, 0, 'no new content -> no messages');
  assert.equal(r2.newByteOffset, r1.newByteOffset, 'offset unchanged when nothing appended');
  ok('extractMessages: unchanged file processes none');

  // Append one line: only the appended line is processed, exactly once.
  writeFileSync(tp, userLine + '\n' + asstLine + '\n' + asstLine2 + '\n');
  const r3 = extractMessages(tp, r1.newByteOffset);
  assert.equal(r3.messages.length, 1, 'only the appended message is processed');
  assert.ok(r3.messages[0].text.includes('second appended'), 'appended message is the right one');
  const r3b = extractMessages(tp, r3.newByteOffset);
  assert.equal(r3b.messages.length, 0, 'appended content is not reprocessed');
  ok('extractMessages: appended line processed once');

  // Rotation/truncation: file shrinks, recorded offset now past EOF -> reprocess from 0.
  const staleOffset = r3.newByteOffset; // larger than the new (shorter) file
  writeFileSync(tp, asstLine2 + '\n'); // brand-new shorter content
  const r4 = extractMessages(tp, staleOffset);
  assert.equal(r4.messages.length, 1, 'rotation resets to 0 and reads the new content');
  assert.ok(r4.messages[0].text.includes('second appended'), 'rotated content read from start');
  ok('extractMessages: rotation/truncation resets to 0');

  // ── memoryFileNeedsRead: mtime+size fast path ──
  assert.equal(memoryFileNeedsRead(undefined, { mtimeMs: 1, size: 10 }), true, 'no mark -> read');
  ok('memoryFileNeedsRead: no mark -> read');

  assert.equal(
    memoryFileNeedsRead({ hash: 'h', syncedAt: 'x', mtimeMs: 5, size: 20 }, { mtimeMs: 5, size: 20 }),
    false, 'matching mtime+size -> skip');
  ok('memoryFileNeedsRead: matching mtime+size -> skip');

  assert.equal(
    memoryFileNeedsRead({ hash: 'h', syncedAt: 'x', mtimeMs: 5, size: 20 }, { mtimeMs: 5, size: 21 }),
    true, 'size change -> read');
  assert.equal(
    memoryFileNeedsRead({ hash: 'h', syncedAt: 'x', mtimeMs: 5, size: 20 }, { mtimeMs: 6, size: 20 }),
    true, 'mtime change -> read');
  ok('memoryFileNeedsRead: mtime or size change -> read');

  assert.equal(
    memoryFileNeedsRead({ hash: 'h', syncedAt: 'x' }, { mtimeMs: 5, size: 20 }),
    true, 'legacy hash-only mark -> read once');
  ok('memoryFileNeedsRead: legacy hash-only mark -> read');

  // ── Secret resolution order + local key file ──
  const home = join(tmp, 'home');
  mkdirSync(join(home, '.ldm', 'secrets'), { recursive: true });
  mkdirSync(join(home, '.openclaw', 'secrets'), { recursive: true });

  // readLocalSecretFile: absent -> undefined.
  assert.equal(readLocalSecretFile('openai-api-key', home), undefined, 'absent key file -> undefined');
  ok('readLocalSecretFile: absent -> undefined');

  // Legacy .openclaw path is found when .ldm is absent.
  writeFileSync(join(home, '.openclaw', 'secrets', 'openai-api-key'), 'sk-openclaw\n');
  assert.equal(readLocalSecretFile('openai-api-key', home), 'sk-openclaw', 'reads .openclaw fallback, trimmed');
  // .ldm path takes precedence over .openclaw.
  writeFileSync(join(home, '.ldm', 'secrets', 'openai-api-key'), 'sk-ldm\n');
  assert.equal(readLocalSecretFile('openai-api-key', home), 'sk-ldm', '.ldm wins over .openclaw');
  ok('readLocalSecretFile: .ldm precedence + trim');

  // resolveSecret precedence: env beats file beats op.
  let opCalls = 0;
  const op = () => { opCalls++; return 'sk-op'; };

  assert.equal(
    resolveSecret({ env: 'sk-env', fileName: 'openai-api-key', op, home }), 'sk-env',
    'env wins over file and op');
  assert.equal(opCalls, 0, 'op not called when env present');
  ok('resolveSecret: env wins, op not called');

  assert.equal(
    resolveSecret({ env: undefined, fileName: 'openai-api-key', op, home }), 'sk-ldm',
    'file wins over op when env absent');
  assert.equal(opCalls, 0, 'op not called when key file present');
  ok('resolveSecret: local key file wins over op');

  // op is the final fallback only when override, env, and file are all empty.
  const emptyHome = join(tmp, 'empty-home');
  mkdirSync(emptyHome, { recursive: true });
  assert.equal(
    resolveSecret({ env: undefined, fileName: 'nope-key', op, home: emptyHome }), 'sk-op',
    'op used as last resort');
  assert.equal(opCalls, 1, 'op called exactly once as fallback');
  ok('resolveSecret: op is last-resort fallback');

  console.log(`\nAll ${passed} assertions passed.`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
