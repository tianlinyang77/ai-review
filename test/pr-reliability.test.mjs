import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { reviewPrBatches } from '../src/pr-review.mjs';
import { createModelUsageMeter } from '../src/model-usage.mjs';
import { limitModelConcurrency, ReviewState } from '../src/review-state.mjs';

const patch = '@@ -0,0 +1,200 @@\n' + '+answer = read(input)\n'.repeat(200);
const file = { filename: 'a.py', status: 'added', patch };
const finding = {
  priority: 'P2', title: 'Missing input guard', file: 'a.py', line: 1,
  trigger: 'empty input', evidence: 'read(input) called directly',
  impact: 'read throws', suggestion: 'check the input',
};
const candidate = JSON.stringify({ findings: [finding] });
const clean = JSON.stringify({ findings: [] });
const confirmed = JSON.stringify({ confirmed: [0] });
const options = { repository: 'example/project', pullNumber: 1, title: 'Example', files: [file], log() {} };
const timeout = () => new DOMException('request timed out', 'TimeoutError');
const httpError = status => Object.assign(new Error('upstream body must stay private'), { status });

async function makeState(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-reliability-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return new ReviewState(directory);
}

test('a generation timeout retries the same splittable batch once with a longer limit', async () => {
  const calls = [];
  const client = { async generateReview(request) {
    calls.push(request);
    if (calls.length === 1) throw timeout();
    return clean;
  } };
  const result = await reviewPrBatches({ ...options, client });
  assert.equal(result.partial, false);
  assert.deepEqual(calls.map(r => r.stage), ['generation', 'generation']);
  assert.equal(calls[0].input, calls[1].input);
  assert.equal(calls[0].timeoutMs, undefined);
  assert.equal(calls[1].timeoutMs, 300000);
  assert.equal(typeof calls[0].isCurrent, 'function');
  assert.equal(result.providerFailure, null);
});

test('generation and verification each get the initial timeout and one extended retry', async () => {
  const calls = [];
  const client = { async generateReview({ stage, timeoutMs }) {
    calls.push([stage, timeoutMs]);
    if (calls.length === 1 || calls.length === 3) throw timeout();
    return stage === 'generation' ? candidate : confirmed;
  } };
  const result = await reviewPrBatches({ ...options, client, initialTimeoutMs: 180000 });
  assert.deepEqual(result.reviewFindings, [finding]);
  assert.deepEqual(calls, [
    ['generation', 180000], ['generation', 300000],
    ['verification', 180000], ['verification', 300000],
  ]);
});

test('persistent generation timeouts leave the original batch incomplete without splitting', async t => {
  const state = await makeState(t);
  let calls = 0;
  const client = { async generateReview() { calls++; throw timeout(); } };
  const result = await reviewPrBatches({ ...options, client, state });
  assert.equal(calls, 2);
  assert.equal(result.partial, true);
  assert.equal(result.completed, 0);
  const [record] = await state.entries();
  assert.equal(record.results[0].children, undefined);
  assert.equal(record.results[0].failure.code, 'timeout');
  assert.equal(result.timeoutFailures, 1);
  const resumed = await reviewPrBatches({ ...options, client, state });
  assert.equal(calls, 3);
  assert.equal(resumed.timeoutFailures, 1);
});

test('only oversized generation input splits; continuation reuses its completed child', async t => {
  const state = await makeState(t);
  const inputs = [];
  const client = { async generateReview({ input }) {
    inputs.push(input);
    if (inputs.length === 1) throw httpError(413);
    if (inputs.length === 3) throw httpError(503);
    return clean;
  } };
  const first = await reviewPrBatches({ ...options, client, state });
  assert.equal(first.providerFailure, 'unavailable');
  assert.equal(first.partial, true);
  const [saved] = await state.entries();
  assert.deepEqual(saved.results[0].children.map(child => child.complete), [true, false]);
  const resumed = await reviewPrBatches({ ...options, client, state });
  assert.equal(resumed.partial, false);
  assert.equal(inputs.length, 4);
  assert.equal(inputs[3], inputs[2]);
});

for (const [problem, fail, expectedAttempts] of [
  ['timeout', timeout, 2],
  ['oversized input', () => httpError(413), 1],
  ['non-retryable request error', () => httpError(400), 1],
  ['provider outage', () => httpError(503), 1],
]) {
  test(`verification ${problem} preserves candidates and resumes directly from verification`, async t => {
    const state = await makeState(t);
    const calls = [];
    let resume = false;
    let savedBeforeVerify;
    const client = { async generateReview(request) {
      calls.push(request);
      if (request.stage === 'generation') return candidate;
      savedBeforeVerify ??= (await state.entries())[0].results[0];
      if (!resume) throw fail();
      return confirmed;
    } };
    const first = await reviewPrBatches({ ...options, state, client });
    assert.equal(first.partial, true);
    assert.equal(first.findings, 0);
    assert.equal(first.providerFailure, problem === 'provider outage' ? 'unavailable' : null);
    if (problem === 'non-retryable request error') assert.equal(first.retryableVerificationFailures, 0);
    assert.equal(calls.length, 1 + expectedAttempts);
    assert.equal(typeof calls[1].isCurrent, 'function');
    if (problem === 'timeout') {
      assert.equal(first.timeoutFailures, 1);
      assert.equal(calls[1].input, calls[2].input);
      assert.equal(calls[2].timeoutMs, 300000);
    }
    assert.deepEqual(savedBeforeVerify.pendingVerification.findings, [finding]);
    const [saved] = await state.entries();
    assert.deepEqual(saved.results[0].pendingVerification.findings, [finding]);
    assert.deepEqual(saved.results[0].findings, []);
    assert.equal(saved.results[0].failure.phase, 'verification');
    resume = true;
    const second = await reviewPrBatches({ ...options, state, client });
    assert.deepEqual(second.reviewFindings, [finding]);
    assert.equal(second.partial, false);
    assert.equal(calls.filter(r => r.stage === 'generation').length, 1);
    assert.equal(calls.at(-1).stage, 'verification');
  });
}

const threeBatches = { ...options, batchChars: 5200, files: ['a.py', 'b.py', 'c.py'].map(filename => ({ ...file, filename })) };

const context = (name, origin, score = 1) => ({
  filename: name + '.py', kinds: ['import'], origins: [origin], score, terms: [name], excerpt: 'def ' + name + '(): pass',
});

test('five to three to five excerpts resumes unchanged requests and refreshes only the changed fourth batch', async t => {
  const state = await makeState(t);
  const files = Array.from({ length: 6 }, (_, i) => ({ ...file, filename: 'task_' + i + '.py' }));
  const entries = files.slice(0, 5).map((f, i) => context('fn_' + i, f.filename));
  const calls = [];
  const client = { model: 'local', format: 'openai-chat', async generateReview({ input }) {
    calls.push(input);
    return clean;
  } };
  const resumes = [];
  const run = n => reviewPrBatches({ ...threeBatches, files, client, state, repositoryContext: entries.slice(0, n), maxBatches: 2,
    log(line) { if (line.startsWith('[Review resume]')) resumes.push(line); } });
  for (const [n, completed] of [[5, 2], [3, 4], [5, 5], [5, 6]]) {
    assert.equal((await run(n)).completed, completed);
  }
  assert.deepEqual(calls.map(input => input.match(/FILE: task_(\d).py/)[1]), ['0', '1', '2', '3', '3', '4', '5']);
  assert.equal(new Set(calls).size, 7);
  assert.equal(resumes.length, 2);
  assert.match(resumes[0], /reusedCompleted=2 batches=6$/);
  assert.match(resumes[1], /reusedCompleted=1 batches=6$/);
});

test('returning to an earlier context restores its own completed batches and merges later compatible progress', async t => {
  const state = await makeState(t);
  const calls = [];
  const client = { async generateReview({ input }) {
    calls.push(input);
    return clean;
  } };
  const original = [context('x1', 'a.py')];
  const run = entries => reviewPrBatches({ ...threeBatches, state, client, maxBatches: 2, repositoryContext: entries });
  assert.equal((await run(original)).completed, 2);
  assert.equal((await run([])).completed, 3);
  assert.equal((await run(original)).completed, 3);
  assert.equal((await run([])).completed, 3);
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls).size, 4);
});

test('an earlier timeout does not hide a completed identical request after context recovery', async t => {
  const state = await makeState(t);
  const inputs = [];
  const client = { async generateReview({ input }) {
    inputs.push(input);
    if (inputs.length <= 2) throw timeout();
    return clean;
  } };
  const run = repositoryContext => reviewPrBatches({ ...options, client, state, repositoryContext });
  const contextA = [context('helper', 'other.py')];
  assert.equal((await run(contextA)).timeoutFailures, 1);
  assert.equal((await run([])).completed, 1);
  assert.equal((await run(contextA)).completed, 1);
  assert.equal(new Set(inputs).size, 1);
  assert.equal(inputs.length, 3);
});

test('an unrelated lookup change keeps the timeout checkpoint for the same request only', async t => {
  const state = await makeState(t);
  const budgets = [];
  const client = { async generateReview({ timeoutMs }) {
    budgets.push(timeoutMs);
    throw timeout();
  } };
  for (const origin of ['other.py', 'unrelated.py', 'a.py']) {
    const result = await reviewPrBatches({ ...options, state, client, initialTimeoutMs: 240000,
      repositoryContext: [context('helper', origin)] });
    assert.equal(result.timeoutFailures, 1);
    assert.equal(result.completed, 0);
  }
  assert.deepEqual(budgets, [240000, 300000, 300000, 240000, 300000]);
});

test('an archived pending verdict cannot undo an identical successful verification', async t => {
  const state = await makeState(t);
  const stages = [];
  const client = { async generateReview({ stage }) {
    stages.push(stage);
    if (stage === 'generation') return candidate;
    if (stages.length === 3) return confirmed;
    throw httpError(503);
  } };
  const run = repositoryContext => reviewPrBatches({ ...options, client, state, repositoryContext });
  const original = [context('helper', 'other.py')];
  assert.equal((await run(original)).providerFailure, 'unavailable');
  assert.deepEqual((await run([])).reviewFindings, [finding]);
  const recovered = await run(original);
  assert.equal(recovered.completed, 1);
  assert.deepEqual(recovered.reviewFindings, [finding]);
  assert.deepEqual(stages, ['generation', 'verification', 'verification']);
});

test('a pending verdict still requires verification when only its supporting evidence changes', async t => {
  const state = await makeState(t);
  const calls = [];
  const client = { async generateReview({ stage, input }) {
    calls.push(input);
    if (stage === 'generation') return candidate;
    if (calls.length === 2) throw httpError(503);
    return input.includes('contradicts the finding') ? '{"confirmed":[]}' : confirmed;
  } };
  const run = repositoryContext => reviewPrBatches({ ...options, client, state, repositoryContext });
  const original = [{ ...context('guard', 'other.py'), excerpt: 'contradicts the finding' }];
  assert.equal((await run(original)).providerFailure, 'unavailable');
  assert.equal((await run([])).findings, 1);
  const checked = await run(original);
  assert.equal(checked.completed, 1);
  assert.equal(checked.findings, 0);
  assert.equal(calls.length, 4);
  assert.equal(calls[1], calls[3]);
  assert.notEqual(calls[1], calls[2]);
});

test('changed score invalidates only batches whose rendered inputs reorder', async t => {
  const state = await makeState(t);
  const calls = [];
  const client = { async generateReview({ input }) { calls.push(input); return clean; } };
  const run = score => reviewPrBatches({ ...threeBatches, client, state,
    repositoryContext: [context('x1', 'a.py', score), context('x2', 'a.py', 2)] });
  await run(1);
  await run(3);
  await run(4);
  assert.equal(calls.length, 4);
  assert.ok(calls[0].indexOf('x1.py') > calls[0].indexOf('x2.py'));
  assert.ok(calls[3].indexOf('x1.py') < calls[3].indexOf('x2.py'));
});

test('a verification-only dependency must invalidate a confirmed finding even with identical generation input', async t => {
  const state = await makeState(t);
  const calls = [];
  const client = { async generateReview({ stage, input }) {
    calls.push(input);
    return stage === 'generation' ? candidate : input.includes('new evidence') ? '{"confirmed":[]}' : confirmed;
  } };
  const run = entries => reviewPrBatches({ ...options, client, state, repositoryContext: entries });
  const focus = context('guard', 'elsewhere.py');
  assert.equal((await run([focus])).findings, 1);
  assert.equal((await run([focus, context('irrelevant', 'x.py')])).findings, 1);
  assert.equal(calls.length, 2);
  const changed = { ...focus, excerpt: 'new evidence' };
  assert.equal((await run([changed])).findings, 0);
  assert.equal((await run([changed])).findings, 0);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].includes('<candidates>'));
  assert.ok(calls[2].includes('new evidence'));
  assert.equal((await run([focus])).findings, 1);
  assert.equal(calls.length, 3);
});

test('unchanged visible inputs cannot cross PR, version, model or related-patch boundaries', async t => {
  const state = await makeState(t);
  let calls = 0;
  const generateReview = async () => { calls++; return clean; };
  const defaults = { ...options, state, baseSha: 'base', headSha: 'head', client: { model: 'm1', format: 'chat', generateReview } };
  for (const delta of [{}, { pullNumber: 2 }, { headSha: 'next' }, { baseSha: 'next' }, { title: 'New' },
    { prDescription: 'new' }, { client: { ...defaults.client, model: 'm2' } }, { client: { ...defaults.client, format: 'responses' } },
    { files: [{ ...file, patch: patch + '+another()\n' }] }]) {
    const before = calls;
    await reviewPrBatches({ ...defaults, ...delta });
    await reviewPrBatches({ ...defaults, ...delta });
    assert.equal(calls, before + 1);
  }
});

test('rejected candidates stay out of checkpoints and changed evidence gets a fresh decision', async t => {
  const state = await makeState(t);
  const stages = [];
  const client = { async generateReview({ stage, input }) {
    stages.push(stage);
    if (stage === 'generation') return candidate;
    return input.includes('reject it') ? '{"confirmed":[]}' : confirmed;
  } };
  const run = repositoryContext => reviewPrBatches({ ...options, client, state, repositoryContext });
  const rejecting = [{ ...context('guard', 'other.py'), excerpt: 'reject it' }];
  assert.equal((await run(rejecting)).findings, 0);
  assert.equal(JSON.stringify(await state.entries()).includes(finding.title), false);
  assert.equal((await run([])).findings, 1);
  assert.equal((await run(rejecting)).findings, 0);
  assert.deepEqual(stages, ['generation', 'verification', 'generation', 'verification']);
});

test('a fast slot picks up the third batch while the first is still in flight', async () => {
  const slow = Promise.withResolvers();
  const calls = [];
  const client = { async generateReview({ input }) {
    calls.push(input.match(/FILE: (\w+\.py)/)[1]);
    if (input.includes('FILE: a.py')) await slow.promise;
    return clean;
  } };
  const review = reviewPrBatches({ ...threeBatches, client });
  await setImmediate();
  slow.resolve();
  assert.deepEqual(calls, ['a.py', 'b.py', 'c.py']);
  assert.equal((await review).completed, 3);
  const bounded = await reviewPrBatches({ ...threeBatches, client, maxBatches: 1 });
  assert.equal(bounded.completed, 1);
  assert.equal(bounded.pending, 2);
});

const largePr = { ...threeBatches, files: Array.from({ length: 20 }, (_, i) => ({ ...file, filename: 'part' + i + '.py' })) };

test('both slots wait for a single slow yield decision before dispatching batch three', async () => {
  const decision = Promise.withResolvers();
  let calls = 0, checks = 0;
  const client = { async generateReview() { calls++; return clean; } };
  const review = reviewPrBatches({ ...largePr, client, shouldYield() { checks++; return decision.promise; } });
  await setImmediate();
  decision.resolve(true);
  const result = await review;
  assert.equal(checks, 1);
  assert.equal(calls, 2);
  assert.equal(result.completed, 2);
  assert.equal(result.yielded, true);
});

test('yield waits for the in-flight peer even when the other slot finishes first', async () => {
  const slow = Promise.withResolvers();
  let calls = 0, checks = 0, settled = false;
  const client = { async generateReview() {
    if (++calls === 1) await slow.promise;
    return clean;
  } };
  const review = reviewPrBatches({ ...largePr, client, async shouldYield() { checks++; return true; } })
    .finally(() => { settled = true; });
  await setImmediate();
  slow.resolve();
  assert.equal(settled, false);
  assert.equal(checks, 1);
  assert.equal((await review).completed, 2);
});

test('repeated yields resume untouched batches and finish the last four without yielding', async t => {
  const state = await makeState(t);
  const calls = [];
  let checks = 0;
  const client = { async generateReview({ input }) {
    calls.push(input.match(/FILE: (\w+\.py)/)[1]);
    return clean;
  } };
  const run = () => reviewPrBatches({ ...largePr, state, client, async shouldYield() { return ++checks > 1; } });
  const first = await run();
  assert.equal(first.completed, 4);
  assert.equal(first.yielded, true);
  for (const completed of [6, 8, 10, 12, 14, 16]) {
    const next = await run();
    assert.equal(next.completed, completed);
    assert.equal(next.yielded, true);
  }
  const last = await run();
  assert.equal(last.yielded, false);
  assert.equal(last.partial, false);
  assert.equal(last.completed, 20);
  assert.equal(checks, 8);
  assert.deepEqual(calls.sort(), largePr.files.map(f => f.filename).sort());
});

test('the metered limiter stops waiting work after a gateway outage', async () => {
  let calls = 0;
  const limited = limitModelConcurrency({ async generateReview() {
    calls++;
    await setImmediate();
    throw httpError(503);
  } }, 1, { log() {} });
  const meter = createModelUsageMeter(limited);
  const result = await meter.createScope().run(() => reviewPrBatches({ ...threeBatches, client: meter.client }));
  assert.equal(calls, 1);
  assert.equal(result.providerFailure, 'unavailable');
  assert.equal(result.cancelled, false);
  assert.equal(result.pending, 1);
  assert.equal(limited.pressure().waiting, 0);
});

test('a peer outage stops follow-up verification and subsequent groups, preserving in-flight candidates', async t => {
  const state = await makeState(t);
  const calls = [];
  const client = { async generateReview(request) {
    calls.push(request);
    if (request.input.includes('FILE: b.py')) throw httpError(429);
    await setImmediate();
    return candidate;
  } };
  const result = await reviewPrBatches({ ...threeBatches, client, state });
  assert.equal(result.providerFailure, 'unavailable');
  assert.equal(result.cancelled, false);
  assert.equal(result.findings, 0);
  assert.deepEqual(calls.map(r => r.stage), ['generation', 'generation']);
  const [saved] = await state.entries();
  assert.deepEqual(saved.results[0].pendingVerification.findings, [finding]);
  assert.equal(saved.results[2], null);
  assert.ok(!JSON.stringify(saved).includes('upstream body must stay private'));
});

test('provider authentication failure aborts subsequent groups and a concurrent format retry', async () => {
  let calls = 0;
  const client = { async generateReview() {
    if (++calls === 1) throw httpError(401);
    await setImmediate();
    return 'not json';
  } };
  const result = await reviewPrBatches({ ...threeBatches, client });
  assert.equal(calls, 2);
  assert.equal(result.providerFailure, 'authentication');
  assert.equal(result.partial, true);
});

test('provider failure inside a split leaves its unattempted child pending', async t => {
  const state = await makeState(t);
  let calls = 0;
  const client = { async generateReview() {
    if (++calls === 1) throw httpError(413);
    throw Object.assign(new Error('offline'), { code: 'provider_cooldown' });
  } };
  const result = await reviewPrBatches({ ...options, state, client });
  assert.equal(calls, 2);
  assert.equal(result.providerFailure, 'unavailable');
  const [saved] = await state.entries();
  assert.equal(saved.results[0].children[1], null);
});

test('an ordinary bad request is not retried', async () => {
  let calls = 0;
  const client = { async generateReview() { calls++; throw httpError(400); } };
  const result = await reviewPrBatches({ ...options, client });
  assert.equal(calls, 1);
  assert.equal(result.partial, true);
  assert.equal(result.providerFailure, null);
});

test('a changed snapshot cancels the task and a failed version lookup propagates to the worker', async () => {
  for (const code of ['snapshot_changed', 'snapshot_unavailable']) {
    let calls = 0;
    const client = { async generateReview() { calls++; throw Object.assign(new Error(code), { code }); } };
    const run = reviewPrBatches({ ...options, client });
    if (code === 'snapshot_unavailable') await assert.rejects(run, { code });
    else assert.equal((await run).cancelled, true);
    assert.equal(calls, 1);
  }
});
