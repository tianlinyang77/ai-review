import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createReviewDispatcher } from '../src/review-dispatcher.mjs';
import { createModelUsageMeter } from '../src/model-usage.mjs';
import { ReviewQueue, ReviewState, limitModelConcurrency } from '../src/review-state.mjs';
import { reviewPrBatches } from '../src/pr-review.mjs';
import { createDashboardSnapshot } from '../src/dashboard.mjs';
import { App, Octokit, RequestError } from 'octokit';
import { githubRetryDecision, reviewOctokitOptions } from '../src/retry-policy.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-dispatch-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return { dir, queue: new ReviewQueue(dir), state: new ReviewState(dir) };
}

async function drained(dispatcher) {
  const deadline = performance.now() + 5000;
  while (dispatcher.runtime().activeWorkers || dispatcher.runtime().recoveryActive) {
    assert.ok(performance.now() < deadline, 'dispatcher failed to release workers');
    await setImmediate();
  }
}

function githubError(status, method = 'GET', headers = {}, url = '/private-path') {
  return new RequestError('private-message', status, {
    request: { method, url, headers: { authorization: 'private-authorization' } },
    response: { headers, data: 'private-body' },
  });
}

test('GitHub worker retries respect rate limits, but do not replay ambiguous writes or permanent failures', () => {
  const now = 1_000_000;
  const decide = error => githubRetryDecision({}, error, now);
  assert.equal(decide(githubError(403, 'GET', { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1400' })).notBefore, 1400000);
  assert.equal(decide(githubError(429, 'GET', { 'retry-after': '120' })).notBefore, 1120000);
  assert.equal(decide(githubError(503, 'POST', {}, '/app/installations/8/access_tokens')).status, 'queued');
  assert.equal(decide(githubError(503, 'POST')).reason, 'github_write_uncertain');
  assert.equal(decide(githubError(502, 'PATCH')).reason, 'github_write_uncertain');
  for (const code of [400, 401, 403, 404, 422]) {
    assert.equal(decide(githubError(code)).reason, 'github_request_failed');
  }
  assert.equal(decide(Object.assign(new Error(), { status: 503 })), null);
  const snapshot = Object.assign(new Error('unavailable', { cause: githubError(503) }), { code: 'snapshot_unavailable' });
  assert.equal(decide(snapshot).githubFailure.category, 'unavailable');
  assert.equal(githubRetryDecision({ githubRetries: 18 }, snapshot).reason, 'github_retry_exhausted');
});

test('Octokit installation reads return transient failure to the queue after one HTTP attempt', async () => {
  let calls = 0;
  const app = new App({ appId: 123, privateKey: 'synthetic', Octokit: Octokit.defaults(options => {
    const config = reviewOctokitOptions(options);
    if (!options.auth.installationId) return config;
    return { ...config, auth: undefined, authStrategy: undefined, request: { fetch: async () => {
      calls++;
      return new Response('offline', { status: 503 });
    } } };
  }) });
  const client = await app.getInstallationOctokit(42);
  await assert.rejects(client.rest.pulls.get({ owner: 'demo', repo: 'test', pull_number: 1 }),
    error => githubRetryDecision({}, error)?.reason === 'github_retry_scheduled');
  assert.equal(calls, 1);
});

test('GitHub read failure releases the CI recovery lane and uses disk delay across a restart', async t => {
  const { queue, dir } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const errors = [];
  t.mock.method(console, 'error', line => errors.push(line));
  let attempts = 0;
  const service = queue => createReviewDispatcher({ queue, workers: 1,
    meter: createModelUsageMeter(limitModelConcurrency({}, 1)),
    async reviewWorkflowRun() {
      if (++attempts === 1) throw githubError(503);
      return { status: 'done' };
    } });
  const id = await queue.enqueue({ kind: 'ci', runConclusion: 'success' });
  const first = service(queue);
  await first.dispatch();
  await drained(first);
  const waiting = await queue.get(id);
  assert.equal(waiting.githubRetries, 1);
  assert.equal(waiting.notBefore, 1060000);
  assert.equal(waiting.reason, 'github_retry_scheduled');
  assert.doesNotMatch(JSON.stringify([waiting, errors]), /private-/);
  assert.match(errors[0], /unavailable/);
  const restarted = new ReviewQueue(dir);
  await restarted.recover();
  const next = service(restarted);
  t.mock.timers.tick(59999);
  await next.dispatch();
  assert.equal(attempts, 1);
  t.mock.timers.tick(1);
  await next.dispatch();
  await drained(next);
  const done = await restarted.get(id);
  assert.equal(done.firstStartedAt, waiting.firstStartedAt);
  assert.equal(done.status, 'done');
  assert.equal(done.reason, undefined);
  assert.equal(attempts, 2);
});

test('five busy PRs leave one success-only CI lane and preserve skipped job history', async t => {
  const { queue } = await fixture(t);
  const pr = Promise.withResolvers(), ci = Promise.withResolvers();
  const meter = createModelUsageMeter(limitModelConcurrency({}, 8));
  const dispatcher = createReviewDispatcher({ queue, workers: 5, meter,
    reviewPullRequest: () => pr.promise, reviewWorkflowRun: () => ci.promise });
  for (let i = 0; i < 5; i++) await queue.enqueue({ pullNumber: i });
  await dispatcher.dispatch();
  const failed = await queue.enqueue({ kind: 'ci', runConclusion: 'failure' });
  const legacy = await queue.enqueue({ kind: 'ci' });
  const skip = await queue.enqueue({ kind: 'ci', runConclusion: 'neutral' }, { skipReason: 'run_not_eligible' });
  const success = await queue.enqueue({ kind: 'ci', runConclusion: 'success' });
  await dispatcher.dispatch();
  assert.equal(dispatcher.runtime().activeWorkers, 5);
  assert.equal(dispatcher.runtime().recoveryActive, true);
  assert.equal((await queue.get(success)).status, 'running');
  assert.equal((await queue.get(skip)).status, 'skipped');
  assert.equal((await queue.get(failed)).status, 'queued');
  assert.equal((await queue.get(legacy)).status, 'queued');
  ci.resolve({ status: 'done' });
  pr.resolve({ status: 'done' });
  await drained(dispatcher);
  await dispatcher.dispatch();
  await drained(dispatcher);
  assert.equal((await queue.get(legacy)).status, 'done');
  assert.equal((await queue.get(failed)).status, 'done');
  assert.equal(await queue.next(), undefined);
});

test('give a new PR a turn then serve the oldest eligible failure CI even during a PR burst', async t => {
  const { queue } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const order = [];
  const run = async job => { order.push(job.id); return { status: 'done' }; };
  const dispatcher = createReviewDispatcher({ queue, workers: 1, meter: createModelUsageMeter(limitModelConcurrency({}, 8)),
    reviewPullRequest: run, reviewWorkflowRun: run });
  const ci = await queue.enqueue({ kind: 'ci', runConclusion: 'failure' });
  t.mock.timers.tick(1);
  const pr = await queue.enqueue({ pullNumber: 101 });
  t.mock.timers.tick(1);
  const newer = await queue.enqueue({ pullNumber: 102 });
  while (await queue.next()) {
    await dispatcher.dispatch();
    await drained(dispatcher);
  }
  assert.deepEqual(order, [pr, ci, newer]);
});

test('502 defers the PR on disk, keeps the completed batch, restores after restart and accounts once', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1000000 });
  const { dir, queue, state } = await fixture(t);
  const calls = [];
  const adapter = { model: 'test', format: 'openai-chat', async generateReview({ input, onMetadata }) {
    calls.push(input);
    if (calls.length === 2) throw Object.assign(new Error(), { status: 502 });
    onMetadata({ totalTokens: 27 });
    return '{"findings":[]}';
  } };
  const files = ['item1','item2'].map(filename => ({ filename, status: 'added', patch: '+source\n'.repeat(800) }));
  function service(queue) {
    const meter = createModelUsageMeter(limitModelConcurrency(adapter, 8, { log() {} }));
    return createReviewDispatcher({ queue, workers: 5, meter, reviewWorkflowRun: async () => ({ status: 'done' }),
      async reviewPullRequest(job) {
        const result = await reviewPrBatches({ ...job, state, client: meter.client, files, log() {} });
        return { status: result.partial ? 'paused' : 'done', providerFailure: result.providerFailure };
      } });
  }
  const dispatcher = service(queue);
  const id = await queue.enqueue({ repository: 'a/b', pullNumber: 8, headSha: 'v1' });
  await dispatcher.dispatch();
  await drained(dispatcher);
  const deferred = await queue.get(id);
  assert.equal(deferred.status, 'queued');
  assert.equal(deferred.notBefore, 1030000);
  assert.equal(deferred.usage.requests, 1);
  const dash = await createDashboardSnapshot({ queue, ...dispatcher.runtime(), modelConfigured: true });
  assert.equal(dash.service.status, 'attention');
  assert.equal(dash.runtime.modelPressure.active, 0);
  const success = await queue.enqueue({ kind: 'ci', runConclusion: 'success' });
  await dispatcher.dispatch();
  await drained(dispatcher);
  assert.equal((await queue.get(success)).status, 'done');
  const restarted = new ReviewQueue(dir);
  await restarted.recover();
  const next = service(restarted);
  t.mock.timers.tick(29999);
  await next.dispatch();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(1);
  await next.dispatch();
  await drained(next);
  const finished = await restarted.get(id);
  assert.equal(finished.status, 'done');
  assert.equal(finished.reason, undefined);
  assert.equal(finished.usage.totalTokens, 54);
  assert.equal(calls.length, 3);
  assert.equal(calls[2], calls[1]);
});

test('a sustained 218 minute 502 outage allows only real probes and resumes after recovery', async t => {
  const now = 1_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { queue } = await fixture(t);
  let attempts = 0;
  const adapter = { async generateReview() {
    attempts++;
    if (Date.now() < now + 218 * 60000) throw Object.assign(new Error(), { status: 502 });
    return 'ok';
  } };
  const meter = createModelUsageMeter(limitModelConcurrency(adapter, 8, { log() {} }));
  const dispatcher = createReviewDispatcher({ queue, workers: 5, meter,
    async reviewWorkflowRun() { await meter.client.generateReview({ stage: 'ci' }); return { status: 'done' }; } });
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await queue.enqueue({ kind: 'ci', runConclusion: 'failure' }));
  while (Date.now() < now + 218 * 60000) {
    await dispatcher.dispatch();
    await drained(dispatcher);
    const { retryAt } = dispatcher.runtime().modelPressure;
    assert.ok(retryAt > Date.now());
    t.mock.timers.setTime(retryAt);
  }
  assert.ok(attempts <= 48);
  const before = attempts;
  for (const id of ids) assert.equal((await queue.get(id)).status, 'queued');
  await dispatcher.dispatch();
  await drained(dispatcher);
  await dispatcher.dispatch();
  await drained(dispatcher);
  for (const id of ids) assert.equal((await queue.get(id)).status, 'done');
  assert.equal(attempts - before, ids.length);
});

test('a large PR can yield repeatedly without resetting its first start or repeating completed roots', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { queue, state } = await fixture(t);
  const calls = [], starts = [];
  const files = Array.from({ length: 32 }, (_, i) => ({
    filename: `part${i}.py`, status: 'added', patch: '+value = 1\n'.repeat(600),
  }));
  const meter = createModelUsageMeter(limitModelConcurrency({ async generateReview({ input, onMetadata }) {
    calls.push(input);
    onMetadata({ totalTokens: 5 });
    return '{"findings":[]}';
  } }, 8, { log() {} }));
  const dispatcher = createReviewDispatcher({ queue, workers: 1, meter,
    async reviewPullRequest(job, shouldYield) {
      starts.push([job.pullNumber, Boolean(shouldYield)]);
      const result = await reviewPrBatches({ ...job, client: meter.client, state, shouldYield, log() {},
        files: job.pullNumber === 1 ? files : files.slice(0,1) });
      return { status: result.partial ? 'paused' : 'done', yielded: result.yielded, summary: { completed: result.completed } };
    },
  });
  const enqueue = pullNumber => queue.enqueue({ pullNumber, repository: 'a/b', headSha: 'test' });
  const large = await enqueue(1);
  t.mock.timers.tick(100);
  const small = await enqueue(2);
  t.mock.timers.tick(100);
  await dispatcher.dispatch();
  await drained(dispatcher);
  const paused = await queue.get(large);
  assert.equal(paused.status, 'queued');
  assert.equal(paused.reason, 'pr_yielded');
  assert.equal(paused.createdAt, 1_000_000);
  assert.equal(paused.summary.completed, 2);
  assert.equal(paused.firstStartedAt, 1_000_200);
  assert.equal((await queue.next()).id, small);
  t.mock.timers.tick(100);
  await dispatcher.dispatch();
  await drained(dispatcher);
  await enqueue(3);
  t.mock.timers.tick(10);
  await enqueue(4);
  for (let i = 0; i < 4; i++) {
    await dispatcher.dispatch();
    await drained(dispatcher);
  }
  assert.deepEqual(starts, [[1, true], [2, true], [3, true], [1, true], [4, true], [1, true]]);
  assert.equal(new Set(calls).size, 35);
  assert.equal(calls.length, 35);
  assert.equal((await queue.get(large)).firstStartedAt, paused.firstStartedAt);
  assert.equal((await queue.get(large)).status, 'done');
  assert.equal((await queue.get(large)).usage.totalTokens, 160);
});
