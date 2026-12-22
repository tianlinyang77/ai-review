import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDashboardSnapshot, dashboardAuthorized, loadDashboardAssets } from '../src/dashboard.mjs';
import { ReviewQueue } from '../src/review-state.mjs';
import { githubRetryDecision, modelTimeoutDecision, providerRetryDecision, verificationRetryDecision } from '../src/retry-policy.mjs';

const now = Date.parse('2026-03-02T06:34:56.000Z');
const hour = 3_600_000;
const day = 24 * hour;

test('the production console and its assets load on both routes without bypassing authentication', async () => {
  const assets = await loadDashboardAssets();
  const html = assets.get('/').body.toString();
  assert.equal(html, assets.get('/next/').body.toString());
  assert.doesNotMatch(html, /data-preview/);
  assert.match(html, /累计暂停记录/);
  assert.ok(assets.has('/legacy/'));
  for (const [, url] of html.matchAll(/(?:href|src)="(\/next\/[^"]+)"/g)) assert.ok(assets.has(url), url);
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  assert.equal(ids.length, new Set(ids).size);
  assert.equal(dashboardAuthorized({ headers: {} }, 'fixture'), false);
  assert.equal(dashboardAuthorized({ headers: { authorization: 'Bearer fixture' } }, 'fixture'), true);
});

async function fixture(t, rows) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'review-dashboard-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const queue = new ReviewQueue(directory);
  for (const [index, row] of rows.entries()) await queue.store.write(index, row);
  return queue;
}

test('empty windows include every rolling bucket and the current Shanghai month', async t => {
  const queue = await fixture(t, []);
  const { activity, activeJobs, generatedAt } = await createDashboardSnapshot({ queue, now });
  assert.deepEqual(activeJobs, []);
  for (const [name, count, width] of [['last24h', 24, hour], ['last7d', 7, day], ['last30d', 30, day]]) {
    const { buckets } = activity[name];
    assert.equal(buckets.length, count);
    assert.equal(buckets.at(-1).endAt, generatedAt);
    for (const [i, bucket] of buckets.entries()) {
      assert.equal(Date.parse(bucket.endAt) - Date.parse(bucket.startAt), width);
      if (i) assert.equal(buckets[i - 1].endAt, bucket.startAt);
    }
  }
  assert.deepEqual(activity.all.buckets, [{
    startAt: '2026-02-28T16:00:00.000Z', endAt: generatedAt,
    received: 0, pr: 0, ci: 0, done: 0, findings: 0, paused: 0,
    requests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0,
  }]);
});

test('the active list is independent of the newest 50 jobs and orders queued jobs by creation', async t => {
  const queue = await fixture(t, [
    ...Array.from({ length: 50 }, () => ({ status: 'skipped', createdAt: now })),
    { status: 'queued', kind: 'ci', runId: 8, createdAt: now - hour },
    { status: 'queued', pullNumber: 7, createdAt: now - day, updatedAt: now - 1000,
      notBefore: now + hour, reason: 'provider_retry_scheduled' },
    { status: 'running', pullNumber: 6, createdAt: now - 2000 },
    { status: 'paused', createdAt: now - day },
  ]);
  const entries = t.mock.method(queue.store, 'entries');
  const { jobs, activeJobs, attentionJobs } = await createDashboardSnapshot({ queue, now });
  assert.equal(entries.mock.callCount(), 1);
  assert.equal(jobs.length, 50);
  assert.ok(jobs.every(job => job.status === 'skipped'));
  assert.equal(attentionJobs.length, 1);
  assert.deepEqual(activeJobs.map(job => job.reference), ['PR #6', 'PR #7', 'Run 8']);
  assert.equal(activeJobs[0].retryAt, null);
  assert.equal(activeJobs[1].retryAt, '2026-03-02T07:34:56.000Z');
  assert.equal(activeJobs[1].elapsedSeconds, 86400);
  assert.equal(activeJobs[1].ageSeconds, 1);
});

test('live progress only overrides running PRs in public views without mutating jobs or exposing IDs', async t => {
  const rows = [
    { id: 'private-id-a', kind: 'pr', status: 'running', pullNumber: 1, createdAt: now },
    { id: 'private-id-b', kind: 'ci', status: 'running', runId: 2, createdAt: now - 1 },
    { id: 'private-id-c', kind: 'pr', status: 'queued', pullNumber: 3, createdAt: now - 2 },
    { id: 'private-id-d', kind: 'pr', status: 'done', pullNumber: 4, createdAt: now - 3 },
  ].map(row => ({ ...row, summary: { batches: 3, completed: 1 } }));
  const queue = await fixture(t, rows);
  const entries = t.mock.method(queue.store, 'entries');
  const live = { batches: 6, completed: 4, failures: 1, findings: 2 };
  const liveProgress = new Map(rows.map(row => [row.id, live]));
  const snapshot = await createDashboardSnapshot({ queue, now, liveProgress });
  const expected = { completed: 4, total: 6, failures: 1, findings: 2 };
  for (const list of [snapshot.activeJobs, snapshot.jobs]) {
    assert.deepEqual(list.find(job => job.reference === 'PR #1').progress, expected);
    assert.ok(list.filter(job => job.reference !== 'PR #1').every(job => job.progress.completed === 1));
  }
  assert.deepEqual(await entries.mock.calls[0].result, rows);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-id/);
});

test('arrivals use creation time while completions, paused jobs and metering use update time', async t => {
  const usage = { requests: 2, inputTokens: 7, outputTokens: 4, reasoningTokens: 3, totalTokens: 11 };
  const queue = await fixture(t, [
    { repository: 'org/a', status: 'done', createdAt: now - 30 * day - 1, updatedAt: now - day,
      summary: { findings: 4 }, usage },
    { repository: 'org/b', kind: 'ci', status: 'done', createdAt: now - day, updatedAt: now - 23 * hour,
      summary: { findings: 99 }, usage },
    { repository: 'org/c', status: 'paused', createdAt: now - 7 * day, updatedAt: now - hour,
      summary: { findings: 99 }, usage },
    { repository: 'org/b', status: 'skipped', createdAt: now - 30 * day, updatedAt: now },
    { repository: 'org/b', kind: 'ci', status: 'stale', createdAt: now - 1000, updatedAt: now },
    { repository: 'org/d', status: 'done', createdAt: now, summary: { findings: 1 },
      usage: { requests: 0, totalTokens: 1000 } },
    { repository: 'org/e', status: 'done', createdAt: now - 1, updatedAt: now + 1, usage },
    { repository: 'org/f', kind: 'ci', status: 'done', createdAt: now + 1, usage },
    { repository: 'org/g', status: 'done', createdAt: now - 7 * day - 1, usage },
    { repository: 'org/h', status: 'paused', createdAt: now - 30 * day - 1, usage },
  ]);
  const snapshot = await createDashboardSnapshot({ queue, now });
  const { activity, totals, rankings } = snapshot;
  assert.equal(totals.completed24h, 3);
  const { buckets, ...today } = activity.last24h;
  assert.deepEqual(today, {
    received: 4, pr: 2, ci: 2, repositories: 3, done: 3, donePr: 2, doneCi: 1, findings: 5, paused: 1,
  });
  assert.equal(buckets[0].ci, 1);
  assert.equal(buckets[0].findings, 4);
  assert.equal(buckets[1].done, 1);
  assert.equal(buckets.at(-1).paused, 1);
  assert.equal(buckets.at(-1).findings, 1);
  assert.deepEqual(snapshot.usage.windows.last24h, {
    jobs: 3, requests: 6, inputTokens: 21, outputTokens: 12, reasoningTokens: 9, totalTokens: 33,
  });
  assert.equal(snapshot.usage.daily.days, 30);
  assert.equal(rankings.tokenUsage.trackedJobs, 3);
  assert.equal(rankings.activeRepositories.length, 4);
  for (const [name, received, done, paused, requests] of [
    ['last24h', 4, 3, 1, 6], ['last7d', 5, 3, 1, 6], ['last30d', 7, 4, 1, 8], ['all', 9, 4, 2, 10],
  ]) {
    const period = activity[name];
    const metering = name === 'all' ? snapshot.usage : snapshot.usage.windows[name];
    assert.deepEqual([period.received, period.done, period.paused, metering.requests], [received, done, paused, requests]);
    for (const field of ['received', 'pr', 'ci', 'done', 'findings', 'paused', 'requests', 'inputTokens', 'outputTokens', 'totalTokens']) {
      const sum = period.buckets.reduce((total, bucket) => total + bucket[field], 0);
      assert.equal(sum, period[field] ?? metering[field], `${name}.${field}`);
    }
  }
});

test('monthly buckets respect Shanghai midnight across a year boundary and keep empty months', async t => {
  const queue = await fixture(t, [
    { status: 'done', createdAt: Date.parse('2025-12-31T15:59:59.999Z'), updatedAt: Date.parse('2025-12-31T16:00:00.000Z') },
    { status: 'queued', createdAt: now },
  ]);
  const { activity } = await createDashboardSnapshot({ queue, now });
  assert.deepEqual(activity.all.buckets.map(b => [b.startAt, b.received, b.done]), [
    ['2025-11-30T16:00:00.000Z', 1, 0],
    ['2025-12-31T16:00:00.000Z', 0, 1],
    ['2026-01-31T16:00:00.000Z', 0, 0],
    ['2026-02-28T16:00:00.000Z', 1, 0],
  ]);
});

test('the queue measures first wait once and excludes retry backoff, subsequent waits and restart downtime from execution', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const queue = await fixture(t, []);
  const id = await queue.enqueue({ pullNumber: 321 });
  const snapshot = async (extra = {}) => createDashboardSnapshot({ queue, ...extra });
  t.mock.timers.tick(5000);
  const waiting = await snapshot();
  assert.equal(waiting.latency.waitingFirst, 1);
  assert.equal(waiting.latency.oldestFirstWaitSeconds, 5);
  assert.equal(waiting.latency.p90FirstWaitSeconds, null);
  assert.equal(waiting.activeJobs[0].timing.firstWaitSeconds, null);
  const started = await queue.claimNext();
  t.mock.timers.tick(8500);
  const running = await snapshot({ liveTimings: new Map([[id, {modelWaitMs: 1500, modelRequests: 2, modelTimeouts: 1}]]) });
  assert.deepEqual(running.activeJobs[0].timing, { firstWaitSeconds: 5, queuedSeconds: null,
    executionSeconds: 8.5, modelWaitSeconds: 1.5, modelRequests: 2, modelTimeouts: 1 });
  assert.equal(running.latency.waitingFirst, 0);
  assert.equal(running.latency.firstStarts, 1);
  await queue.update(started, 'queued', { notBefore: Date.now()+60000 });
  assert.equal((await snapshot()).activeJobs[0].timing.queuedSeconds, null);
  t.mock.timers.tick(62000);
  assert.equal((await snapshot()).activeJobs[0].timing.queuedSeconds, 2);
  const resumed = await queue.claimNext();
  t.mock.timers.tick(3500);
  await queue.update(resumed, 'queued', { reason: 'pr_yielded', yieldedAt: Date.now() });
  const yielded = await snapshot();
  assert.equal(yielded.activeJobs[0].yielded, true);
  assert.equal(yielded.latency.p90FirstWaitSeconds, 5);
  assert.equal(yielded.activeJobs[0].timing.executionSeconds, 12);
  assert.equal(yielded.latency.waitingFirst, 0);
  await queue.claimNext();
  t.mock.timers.tick(hour);
  await queue.recover();
  const recovered = await snapshot();
  assert.equal(recovered.latency.firstStarts, 0);
  assert.equal(recovered.activeJobs[0].timing.executionSeconds, null);
  assert.equal(recovered.activeJobs[0].timing.firstWaitSeconds, 5);
});

test('PR wait percentiles use all first claims in the last hour, excluding legacy history and CI', async t => {
  const queue = await fixture(t, [
    ...Array.from({length: 10}, (_, i) => ({ status: 'done', timingTracked: true,
      createdAt: now - i * 1000, firstStartedAt: now, executionMs: 0 })),
    { kind: 'ci', status: 'running', createdAt: now - 300000, timingTracked: true, startedAt: now, firstStartedAt: now },
    { status: 'queued', createdAt: now - day },
    { status: 'done', timingTracked: true, createdAt: now - day, firstStartedAt: now - hour, executionMs: 0 },
  ]);
  const result = await createDashboardSnapshot({ queue, now });
  assert.equal(result.latency.firstStarts, 10);
  assert.equal(result.latency.p50FirstWaitSeconds, 4);
  assert.equal(result.latency.p90FirstWaitSeconds, 8);
  assert.equal(result.activeJobs.find(j=>j.status==='queued').timing, null);
  assert.equal(result.latency.p90ModelWaitSeconds, null);
  const { hourly } = result.latency;
  assert.equal(hourly.length, 24);
  assert.deepEqual(hourly.at(-1), {
    startAt: new Date(now - hour).toISOString(), endAt: result.generatedAt, firstStarts: 10, p90FirstWaitSeconds: 8,
  });
  assert.equal(hourly.at(-2).firstStarts, 1);
  assert.equal(hourly.at(-2).p90FirstWaitSeconds, 23 * 3600);
  assert.ok(hourly.slice(0, -2).every(h => h.firstStarts === 0 && h.p90FirstWaitSeconds === null));
});

test('hourly waits include actual zero waits and omit out-of-window first claims', async t => {
  const queue = await fixture(t, [
    { status: 'done', timingTracked: true, createdAt: now - day, firstStartedAt: now - day },
    { status: 'stale', timingTracked: true, createdAt: now - day + 1, firstStartedAt: now - day + 1 },
    { status: 'running', timingTracked: true, createdAt: now, firstStartedAt: now + 1, startedAt: now + 1 },
  ]);
  const { latency } = await createDashboardSnapshot({ queue, now });
  assert.deepEqual(latency.hourly[0], {
    startAt: new Date(now - day).toISOString(), endAt: new Date(now - day + hour).toISOString(),
    firstStarts: 1, p90FirstWaitSeconds: 0,
  });
  assert.ok(latency.hourly.slice(1).every(h => h.firstStarts === 0 && h.p90FirstWaitSeconds === null));
});

test('scheduled GitHub retries expose time and safe labels, then clear the pending reason on claim', async t => {
  t.mock.timers.enable({ apis: ['Date'], now });
  const queue = await fixture(t, []);
  await queue.enqueue({ pullNumber: 7 });
  const job = await queue.claimNext();
  const { status, ...fields } = githubRetryDecision(job, {
    name: 'HttpError', status: 429, request: { method: 'GET', url: 'private-url' },
    response: { headers: { 'retry-after': '60' }, body: 'private-body' },
  });
  await queue.update(job, status, fields);
  const waiting = await createDashboardSnapshot({ queue });
  assert.doesNotMatch(JSON.stringify(waiting), /private-|githubFailure/);
  assert.equal(waiting.totals.attention, 0);
  const [row] = waiting.activeJobs;
  assert.match(row.reason, /GitHub 限流.*自动重试/);
  assert.equal(row.retryAt, new Date(now + 60000).toISOString());
  assert.equal(row.timing.queuedSeconds, null);
  assert.deepEqual(row.retries, { github: 1, provider: 0, timeout: 0, verification: 0 });
  t.mock.timers.tick(60000);
  await queue.claimNext();
  const [running] = (await createDashboardSnapshot({ queue })).activeJobs;
  assert.equal(running.status, 'running');
  assert.equal(running.reason, null);
  assert.equal(running.retryAt, null);
  assert.equal(running.retries.github, 1);
});

test('GitHub writes, exhausted retries and active model recovery remain distinct in dashboard records', async t => {
  const queue = await fixture(t, [
    { status: 'paused', reason: 'github_write_uncertain', githubFailure: { category: 'private-error' } },
    { status: 'paused', reason: 'github_request_failed', githubFailure: { category: 'forbidden' } },
    githubRetryDecision({ githubRetries: 18 }, { name: 'HttpError', status: 503, request: { method: 'GET' } }, now),
    { timeoutRetries: 1, ...modelTimeoutDecision({ timeoutRetries: 1 }, now) },
    providerRetryDecision({ providerRetries: 48 }, 'unavailable', now, now),
    verificationRetryDecision({ retryCount: 3 }, { now }),
    { status: 'paused', reason: 'worker_error' },
    modelTimeoutDecision({}, now),
  ].map((row,i) => ({ ...row, pullNumber: i+1, createdAt: now-i })));
  const snapshot = await createDashboardSnapshot({ queue, now });
  assert.doesNotMatch(JSON.stringify(snapshot), /private-error/);
  const { activeJobs, attentionJobs, attentionSummary } = snapshot;
  assert.match(activeJobs[0].reason, /模型请求超时.*自动续审/);
  assert.equal(activeJobs[0].retries.timeout, 1);
  assert.equal(attentionSummary.githubError, 3);
  assert.equal(attentionSummary.modelError, 2);
  assert.equal(attentionSummary.workerError, 1);
  assert.equal(Object.values(attentionSummary).reduce((sum, n) => sum + n, 0), attentionJobs.length);
  assert.match(attentionJobs[0].nextStep, /避免重复发布/);
  assert.match(attentionJobs[1].reason, /访问受限/);
  assert.ok(attentionJobs.slice(2,6).every(row => row.reason.includes('已用尽')));
  assert.equal(attentionJobs[5].retries.verification, 3);
});
