import test from 'node:test';
import assert from 'node:assert/strict';
import { extractEvidence, readLogStream, planJobEvidence } from '../src/ci-evidence.mjs';
import { analyzeCiJobs } from '../src/ci-analysis.mjs';

test('early exception survives megabytes of later output and launcher summary', async () => {
  const text = 'Traceback (most recent call last):\n  File "test_schedule_chunk_1f1b.py", line 23\nAssertionError: tensors differ\n' +
    'training progress normal\n'.repeat(110000) + 'torch.distributed.elastic ChildFailedError\nexit code 255\n';
  const result = await readLogStream(new Response(text).body);
  assert.ok(result.bytes > 2000000); assert.equal(result.truncated, false);
  assert.match(result.chunks.join('\n'), /AssertionError: tensors differ/);
  assert.ok(result.chunks.every(c => c.length <= 12000));
  assert.ok(result.selectedLines < result.lines);
});

test('download cap and stream failure are disclosed, never full coverage', async () => {
  const capped = await readLogStream(new Response('x'.repeat(10000)).body, { maxBytes: 1000 });
  assert.equal(capped.bytes, 1000); assert.equal(capped.truncated, true);
  const stream = new ReadableStream({ start(c) { c.error(new Error('connection lost')); } });
  const failed = await readLogStream(stream);
  assert.equal(failed.readError, true); assert.equal(failed.available, false);
});

test('NCCL environment ERROR flags do not crowd out real exceptions', () => {
  const noise = Array.from({ length: 3000 }, (_, i) => `PG ID ${i} TORCH_NCCL_PROPAGATE_ERROR: 0 ${'normal '.repeat(80)}`).join('\n');
  const result = extractEvidence(noise + '\nTraceback (most recent call last):\nAssertionError: root failure\n');
  assert.equal(result.matches, 2); assert.match(result.chunks.join(''), /AssertionError: root failure/);
});

test('rank duplicates, credentials and log coordinates handled in extracted windows', () => {
  const log = extractEvidence('token=secret\n[rank0] AssertionError: mismatch\n[rank1] AssertionError: mismatch\n');
  assert.doesNotMatch(log.chunks.join(''), /token=secret/);
  assert.match(log.chunks.join(''), /REDACTED/); assert.match(log.chunks.join(''), /L2:/);
});

test('an exception at the end of a very long line is retained', () => {
  const log = extractEvidence('x'.repeat(12000) + ' AssertionError: root cause');
  assert.match(log.chunks.join(''), /AssertionError: root cause/); assert.equal(log.evidenceClipped, true);
});

test('related changes beyond old prefix and imported module are fully batched', () => {
  const files = [{ filename: 'unrelated.py', patch: '+noise\n'.repeat(20000) },
    { filename: 'test_schedule_chunk_1f1b.py', patch: '+from model_chunk_schedule_plan_with_recompute import plan\n' },
    { filename: 'model_chunk_schedule_plan_with_recompute.py', patch: '+changed\n'.repeat(6000) }];
  const plan = planJobEvidence(files, extractEvidence('AssertionError in test_schedule_chunk_1f1b.py'), { name: 'test' });
  assert.equal(plan.relatedFiles, 2); assert.ok(plan.units.length > 1);
  assert.ok(plan.units.every(u => !u.diff.includes('FILE: unrelated.py')));
  assert.equal(plan.units.map(u => u.diff.match(/\+changed\n/g)?.length || 0).reduce((a,b) => a+b, 0) >= 6000, true);
});

test('a traceback in a later log chunk still receives matching changed-file context', () => {
  const files = [{ filename: 'tests/test_mega.py', status: 'added', patch: '+import expecttest' }];
  const plan = planJobEvidence(files, { chunks: ['L1: setup', 'L2: tests/test_mega.py ModuleNotFoundError: expecttest', 'L3: summary'] }, { name: 'unit' });
  assert.equal(plan.units.length, 3);
  assert.match(plan.units[1].diff, /\+import expecttest/);
});

test('all failed jobs enter plan; budget pauses and resume reuses completed units', async () => {
  let saved, calls = 0, reads = 0;
  const state = { read: async () => saved, write: async (_, value) => { saved = structuredClone(value); } };
  const result = JSON.stringify({ cause: 'AssertionError', category: '代码', relation: '无法确定', basis: '缺少证据', suggestion: '核对断言', verification: '复现', limitations: '未运行', kind: 'unknown', evidence: [] });
  const options = { state, files: [], jobs: Array.from({ length: 6 }, (_, i) => ({ id: i, name: `test-${i}`, conclusion: 'failure' })),
    run: { id: 1, run_attempt: 1 }, pr: { head: { sha: 'a' }, base: { sha: 'b' } }, repository: 'o/r',
    readLog: async () => { reads++; return 'AssertionError: bad'; }, modelClient: { generateReview: async () => { calls++; return result; } } };
  const first = await analyzeCiJobs({ ...options, maxUnits: 2 });
  assert.equal(first.complete, 2); assert.equal(first.pending, 4);
  const second = await analyzeCiJobs(options);
  assert.equal(second.complete, 6); assert.equal(second.pending, 0);
  assert.equal(calls, 6); assert.equal(reads, 6);
});

test('missing log remains incomplete, not a successful all-jobs analysis', async () => {
  const result = await analyzeCiJobs({ files: [], jobs: [{ id: 1, name: 'test' }], run: { id: 1 },
    pr: { head: { sha: 'a' }, base: { sha: 'b' } }, repository: 'o/r',
    readLog: async () => { throw new Error('gone'); }, modelClient: { generateReview: async () => '{}' } });
  assert.equal(result.pending, 1); assert.match(result.coverage, /不完整或不可用/);
});
