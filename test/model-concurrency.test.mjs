import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createModelClient } from '../src/model-client.mjs';
import { limitModelConcurrency } from '../src/model-concurrency.mjs';
import { createModelUsageMeter } from '../src/model-usage.mjs';
import { reviewErrorCode } from '../src/review-errors.mjs';

function client(fetchImpl, events, limit = 8) {
  const adapter = createModelClient({ AI_API_FORMAT: 'openai-chat', AI_BASE_URL: 'https://test.invalid',
    AI_API_KEY: 'never-log-test-key', AI_MODEL: 'GLM-test' }, { fetchImpl });
  return limitModelConcurrency(adapter, limit, { log: line => events.push(line) });
}

const success = () => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] });
const options = { stage: 'generation', input: 'private-code', instructions: 'secret-prompt' };

test('saturated slots go to unserved tasks first, then to the oldest eligible batch', async () => {
  const started = [], gates = new Map();
  const meter = createModelUsageMeter(client(async (url, request) => {
    const name = JSON.parse(request.body).messages[1].content;
    started.push(name);
    await gates.get(name).promise;
    return success();
  }, [], 2));
  const submit = (task, input, stage = 'generation') => {
    gates.set(input, Promise.withResolvers());
    return task.run(() => meter.client.generateReview({ ...options, input, stage }));
  };
  const first = meter.createScope(), big = meter.createScope();
  const initial = [submit(first, 'first-1'), submit(first, 'first-2')];
  const waiting = [submit(big, 'batch-1'), submit(big, 'verify', 'verification'),
    submit(meter.createScope(), 'short'), submit(meter.createScope(), 'ci', 'ci')];
  assert.equal(meter.client.pressure().waiting, 4);
  gates.get('first-1').resolve();
  gates.get('first-2').resolve();
  await Promise.all(initial);
  assert.deepEqual(started, ['first-1', 'first-2', 'batch-1', 'short']);
  gates.get('short').resolve();
  await waiting[2];
  assert.equal(started.at(-1), 'ci');
  waiting.push(submit(meter.createScope(), 'new'));
  gates.get('batch-1').resolve();
  await waiting[0];
  assert.equal(started.at(-1), 'verify');
  for (const gate of gates.values()) gate.resolve();
  await Promise.all(waiting);
  assert.equal(started.at(-1), 'new');
  assert.equal(big.timing().modelRequests, 2);
  assert.equal(meter.client.pressure().active, 0);
});

test('saturated FIFO bounds 50 mixed requests, measures queue wait, and drops superseded versions', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const first = Promise.withResolvers();
  let calls = 0, running = 0, peak = 0;
  const events = [], checked = [];
  const model = client(async () => {
    calls++;
    peak = Math.max(peak, ++running);
    await first.promise;
    running--;
    return success();
  }, events);
  const jobs = Array.from({ length: 50 }, (_, i) => model.generateReview({ ...options,
    stage: ['generation','verification','ci'][i % 3], isCurrent: async () => {
      checked.push(i);
      return i !== 10;
    } }));
  assert.deepEqual(model.pressure(), { active: 8, waiting: 42, retryAt: 0, probing: false });
  t.mock.timers.tick(3500);
  first.resolve();
  const results = await Promise.allSettled(jobs);
  assert.equal(peak, 8);
  assert.deepEqual(checked, Array.from({ length: 42 }, (_, i) => i + 8));
  assert.equal(calls, 49);
  assert.equal(results[10].reason.code, 'snapshot_changed');
  assert.equal(results.filter(r => r.value === 'OK').length, 49);
  assert.equal(events.filter(line => line.includes('"waitMs":3500')).length, 41);
  assert.equal(model.pressure().active, 0);
  assert.deepEqual(model.modelStats(), {
    modelRequests: 49, modelTimeouts: 0, p90ModelWaitSeconds: 3.5, modelWindowSeconds: 3,
  });
});

test('an outage rejects waiters, delays a single probe, then restores all eight slots', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  let calls = 0;
  const events = [], probe = Promise.withResolvers();
  const model = client(async () => {
    calls++;
    if (calls <= 9) return new Response('sensitive details', { status: 502 });
    if (calls === 10) await probe.promise;
    return success();
  }, events);
  const burst = () => Promise.allSettled(Array.from({ length: 30 }, () => model.generateReview(options)));
  const failures = await burst();
  assert.equal(failures.filter(r => r.reason.code === 'provider_cooldown').length, 22);
  assert.equal(calls, 8);
  assert.equal(model.modelStats().modelRequests, 8);
  assert.equal(model.pressure().retryAt, 1_030_000);
  t.mock.timers.tick(30_000);
  await burst();
  assert.equal(calls, 9);
  assert.equal(model.pressure().retryAt, 1_090_000);
  t.mock.timers.tick(60_000);
  const recovery = burst();
  await setImmediate();
  assert.equal(calls, 10);
  assert.equal(model.pressure().probing, true);
  probe.resolve();
  assert.ok((await recovery).every(r => r.value === 'OK'));
  assert.equal(calls, 39);
  assert.equal(model.pressure().retryAt, 0);
  assert.equal(events.length, calls);
  assert.match(events[0], /"http":502/);
  assert.match(events[0], /upstream_error/);
  assert.doesNotMatch(events.join(''), /never-log|secret-prompt|private-code|sensitive details|test.invalid/);
});

test('429 honors Retry-After, while oversize, bad input and timeout do not disable other PRs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const statuses = [400, 413, 0, 429, 200];
  const model = client(async () => {
    const status = statuses.shift();
    if (status === 0) throw new DOMException('test', 'TimeoutError');
    return status === 200 ? success() : new Response('', { status, headers: { 'retry-after': '90' } });
  }, []);
  for (const code of ['request_rejected', 'input_too_large', 'timeout', 'rate_limit']) {
    assert.equal(model.pressure().retryAt, 0);
    await assert.rejects(model.generateReview(options), error => reviewErrorCode(error) === code);
  }
  assert.equal(model.pressure().retryAt, 1_090_000);
  t.mock.timers.tick(89_999);
  await assert.rejects(model.generateReview(options), { code: 'provider_cooldown' });
  t.mock.timers.tick(1);
  assert.equal(await model.generateReview(options), 'OK');
  assert.deepEqual(model.modelStats(), {
    modelRequests: 5, modelTimeouts: 1, p90ModelWaitSeconds: 0, modelWindowSeconds: 90,
  });
  t.mock.timers.tick(3_510_000);
  assert.deepEqual(model.modelStats(), {
    modelRequests: 1, modelTimeouts: 0, p90ModelWaitSeconds: 0, modelWindowSeconds: 3600,
  });
  t.mock.timers.tick(90_000);
  assert.deepEqual(model.modelStats(), {
    modelRequests: 0, modelTimeouts: 0, p90ModelWaitSeconds: null, modelWindowSeconds: 3600,
  });
});

test('P90 uses the nearest rank of completed slot waits, excluding time spent running the request', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const start = Promise.withResolvers();
  const model = client(async () => {
    await start.promise;
    t.mock.timers.tick(1000);
    return success();
  }, [], 1);
  const requests = Array.from({ length: 10 }, () => model.generateReview(options));
  assert.deepEqual(model.modelStats(), {
    modelRequests: 0, modelTimeouts: 0, p90ModelWaitSeconds: null, modelWindowSeconds: 0,
  });
  start.resolve();
  await Promise.all(requests);
  assert.deepEqual(model.modelStats(), {
    modelRequests: 10, modelTimeouts: 0, p90ModelWaitSeconds: 8, modelWindowSeconds: 10,
  });
});

test('concurrent scopes keep retry timing independent of token metadata and one another', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const first = Promise.withResolvers();
  let calls = 0;
  const meter = createModelUsageMeter(client(async () => {
    if (++calls === 1) await first.promise;
    else throw new DOMException('test', 'TimeoutError');
    return Response.json({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
  }, [], 1));
  const prior = { modelWaitMs: 70, modelRequests: 4, modelTimeouts: 1 };
  const pr = meter.createScope();
  const ci = meter.createScope({ requests: 2, totalTokens: 8 }, prior);
  const measurements = [];
  const running = pr.run(() => meter.client.generateReview(options));
  const waiting = ci.run(() => meter.client.generateReview({
    ...options, stage: 'ci', onTransport: event => measurements.push(event),
  }));
  t.mock.timers.tick(1350);
  assert.deepEqual(ci.timing(), prior);
  first.resolve();
  assert.equal(await running, 'OK');
  await assert.rejects(waiting, { name: 'TimeoutError' });
  assert.deepEqual(measurements, [{ waitMs: 1350, timedOut: true }]);
  assert.deepEqual(pr.timing(), { modelWaitMs: 0, modelRequests: 1, modelTimeouts: 0 });
  assert.deepEqual(ci.timing(), { modelWaitMs: 1420, modelRequests: 5, modelTimeouts: 2 });
  assert.deepEqual(pr.snapshot(), { requests: 1, inputTokens: 10, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 });
  assert.deepEqual(ci.snapshot(), { requests: 2, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 8 });
  assert.deepEqual(meter.client.modelStats(), {
    modelRequests: 2, modelTimeouts: 1, p90ModelWaitSeconds: 1.35, modelWindowSeconds: 1,
  });
});

test('GitHub lookup errors after a slot wait cannot trigger model backoff', async () => {
  const events = [];
  const model = client(async () => success(), events, 1);
  const cause = Object.assign(new Error('private GitHub details'), { name: 'HttpError', status: 503 });
  const prior = model.generateReview(options);
  const later = model.generateReview({ ...options, isCurrent: async () => { throw cause; } });
  await prior;
  await assert.rejects(later, error => error.code === 'snapshot_unavailable' && error.cause === cause);
  assert.doesNotMatch(events.join(''), /private GitHub details/);
  assert.equal(model.pressure().retryAt, 0);
  assert.equal(model.pressure().active, 0);
});

test('a recovered endpoint can reject one input without throttling other jobs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const statuses = [503, 413];
  const model = client(async () => new Response('', { status: statuses.shift() }), []);
  await assert.rejects(model.generateReview(options), { status: 503 });
  t.mock.timers.tick(30_000);
  await assert.rejects(model.generateReview(options), { status: 413 });
  assert.equal(model.pressure().retryAt, 0);
});
