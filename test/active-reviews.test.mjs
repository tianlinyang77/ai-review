import assert from 'node:assert/strict';
import test from 'node:test';
import { createActiveReviews } from '../src/active-reviews.mjs';
import { createModelClient } from '../src/model-client.mjs';
import { limitModelConcurrency } from '../src/model-concurrency.mjs';
import { reviewPrBatches } from '../src/pr-review.mjs';

const job = { id: 'old', repository: 'example/project', pullNumber: 15, headSha: 'old-head' };

test('only a different head on the same PR triggers a check, and a delayed webhook cannot cancel the current head', async () => {
  const reviews = createActiveReviews();
  const old = reviews.track(job, async () => false);
  const latest = reviews.track({ ...job, id: 'new', headSha: 'new-head' }, async () => true);
  const unexpected = () => assert.fail('unrelated job checked');
  reviews.track({ ...job, id: 'other-repo', repository: 'example/other' }, unexpected);
  reviews.track({ ...job, id: 'other-pr', pullNumber: 16 }, unexpected);
  assert.equal(reviews.track({ ...job, id: 'ci', kind: 'ci' }, unexpected), undefined);
  await reviews.refresh(job.repository, job.pullNumber, job.headSha);
  assert.equal(latest.aborted, false);
  assert.equal(old.aborted, false);
  await reviews.refresh('Example/Project', job.pullNumber, 'new-head');
  assert.equal(latest.aborted, false);
  assert.equal(old.reason.code, 'snapshot_changed');
});

test('a failed lookup leaves the review running and untracking stops further checks', async () => {
  const reviews = createActiveReviews();
  const signal = reviews.track(job, async () => { throw new Error('lookup failed'); });
  await assert.rejects(reviews.refresh(job.repository, job.pullNumber, 'new-head'), /lookup failed/);
  reviews.untrack(job);
  await reviews.refresh(job.repository, job.pullNumber, 'new-head');
  assert.equal(signal.aborted, false);
});

const replies = {
  'openai-chat': { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }] },
  'openai-responses': { object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }] },
  'anthropic-messages': { content: [{ type: 'text', text: 'OK' }] },
};

function pendingReply(signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Request was not aborted')), 2000);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
}

for (const [format, reply] of Object.entries(replies)) {
  const config = { AI_API_FORMAT: format, AI_BASE_URL: 'https://test.invalid', AI_MODEL: 'test', AI_API_KEY: 'synthetic' };
  test(`${format}: cancelling a stale PR releases the slot to CI without timeout or cooldown`, async () => {
    const reviews = createActiveReviews();
    let current = true;
    const isCurrent = async () => current;
    const signal = reviews.track(job, isCurrent);
    const started = Promise.withResolvers();
    let calls = 0;
    const adapter = createModelClient(config, { async fetchImpl(url, options) {
      const headers = new Headers(options.headers);
      if (format === 'anthropic-messages') assert.equal(headers.get('x-api-key'), 'synthetic');
      else assert.equal(headers.get('authorization'), 'Bearer synthetic');
      if (++calls === 1) {
        started.resolve();
        return pendingReply(options.signal);
      }
      return Response.json(reply);
    } });
    const events = [];
    const model = limitModelConcurrency(adapter, 1, { log: line => events.push(line) });
    const review = reviewPrBatches({
      ...job, title: 'Example', isCurrent, log() {},
      files: [{ filename: 'a.py', status: 'added', patch: '@@ -0,0 +1 @@\n+answer = read(input)' }],
      client: { ...model, generateReview: options => model.generateReview({ ...options, signal }) },
    });
    await started.promise;
    const ci = model.generateReview({ stage: 'ci', input: 'check', instructions: 'test' });
    assert.equal(model.pressure().waiting, 1);
    current = false;
    await reviews.refresh(job.repository, job.pullNumber, 'new-head');
    assert.equal((await review).cancelled, true);
    assert.equal(await ci, 'OK');
    assert.equal(calls, 2);
    assert.match(events[0], /"code":"snapshot_changed"/);
    assert.equal(model.modelStats().modelTimeouts, 0);
    assert.deepEqual(model.pressure(), { active: 0, waiting: 0, retryAt: 0, probing: false });
  });

  test(`${format}: the request deadline still applies without cancelling the PR`, async () => {
    const signal = createActiveReviews().track(job, async () => true);
    const adapter = createModelClient(config, { fetchImpl: (url, options) => pendingReply(options.signal) });
    const model = limitModelConcurrency(adapter, 1, { log() {} });
    await assert.rejects(model.generateReview({ signal, timeoutMs: 20, input: 'check', instructions: 'test' }));
    assert.equal(signal.aborted, false);
    assert.equal(model.modelStats().modelTimeouts, 1);
    assert.equal(model.pressure().retryAt, 0);
  });
}
