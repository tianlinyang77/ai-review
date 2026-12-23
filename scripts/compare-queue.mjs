import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const baseline = process.argv[2];
const slow = process.argv.includes('--slow');
const phase2 = process.argv.includes('--phase2');
const contention = process.argv.includes('--contention');
const baseVersion = phase2 ? '6851239' : 'f50ee14';
assert.ok(baseline && path.isAbsolute(baseline), `Run in candidate root: node scripts/compare-queue.mjs <absolute ${baseVersion} root> [--phase2] [--slow] [--contention]`);
const baseSource = path.join(baseline, 'src');
const hash = createHash('sha256');
for (const file of (await fs.readdir(baseSource)).filter(f => f.endsWith('.mjs')).sort()) {
  hash.update('src/' + file + '\0').update(await fs.readFile(path.join(baseSource, file)));
}
assert.equal(hash.digest('hex'), phase2
  ? '6387713396e58e367541220fe83fa6368a3a33b96103daeaf886839919f0566a'
  : '818dceebba8b0a88a1e629446f94bc02239b0040f4baa23387c2c2fa327928bf', 'baseline src differs from ' + baseVersion);

const jobs = [];
function add(group, count, at, batches) {
  for (let i = 0; i < count; i++) jobs.push({ group, at: at + i, batches, number: jobs.length + 1 });
}
if (contention) {
  // Five two-batch-at-a-time PRs put immediate pressure on the eight-slot baseline.
  add('long', 5, 0, 8);
  for (let i = 0; i < 12; i++) add(i % 4 === 3 ? 'ci' : 'short', 1, 5000 + i * 30000, 1);
} else {
  add('long', 5, 0, 24);
  for (const wave of [5000, 125000]) {
    add('ci', 3, wave, 1);
    add('short', 6, wave + 10, 1);
  }
}
const repository = 'offline/synthetic';
const evidence = 'L1: AssertionError: expected 1, got 0';
const ciResponse = JSON.stringify({ cause: '断言失败', category: '代码', relation: '无法确定', basis: '仅有测试结果',
  suggestion: '检查输出', verification: '重跑测试', limitations: '无其他证据', kind: 'direct', evidence: [evidence] });

function stats(values) {
  const sorted = values.sort((a, b) => a - b);
  const quantile = q => sorted[Math.ceil(sorted.length * q) - 1] / 1000;
  return { p50: quantile(.5), p90: quantile(.9), max: quantile(1) };
}

async function replay(root, workers, limit, dir, initialTimeoutMs) {
  const source = name => import(pathToFileURL(path.join(root, 'src', name + '.mjs')));
  const { createReviewDispatcher } = await source('review-dispatcher');
  const { ReviewQueue, ReviewState, limitModelConcurrency } = await source('review-state');
  const { createModelUsageMeter } = await source('model-usage');
  const { reviewPrBatches } = await source('pr-review');
  const { analyzeCiJobs } = await source('ci-analysis');
  const queue = new ReviewQueue(dir), state = new ReviewState(dir);
  const events = [];
  const delay = ms => new Promise(resolve => events.push({ at: now + ms, run: resolve }));
  const records = jobs.map(job => ({ ...job, claims: 0, calls: 0 }));
  const successes = [];
  let now = 0, peakWorkers = 0, active = 0, peakModel = 0, peakWaiting = 0;
  Date.now = () => 1_000_000 + now;
  const meter = createModelUsageMeter(limitModelConcurrency({
    model: 'synthetic', format: 'openai-chat',
    async generateReview({ input, stage, onMetadata, timeoutMs = 120000 }) {
      const match = stage === 'ci' ? input.match(/^Workflow: ci(\d+)/) : input.match(/FILE: pr(\d+)_(\d+)\.py/);
      const number = Number(match[1]), batch = Number(match[2] ?? 1);
      records[number - 1].firstRequest ??= now;
      records[number - 1].calls++;
      peakModel = Math.max(peakModel, ++active);
      const skew = number * 25 + batch;
      const curve = [45, 55, 60, 65, 70, 75, 80, 90, 90, 100, 110, 115, 135, 160, 200, 230];
      const duration = (slow ? (stage === 'ci' ? 55 : curve[(number * 7 + batch) % curve.length]) : 20) * 1000 + skew;
      await delay(Math.min(duration, timeoutMs));
      active--;
      if (duration > timeoutMs) throw new DOMException('synthetic deadline', 'TimeoutError');
      successes.push(number + '/' + batch);
      onMetadata({ totalTokens: 1 });
      return stage === 'ci' ? ciResponse : '{"findings":[]}';
    },
  }, limit, { log() {} }));

  async function start(job) {
    const record = records[(job.pullNumber ?? job.runId) - 1];
    record.firstClaim ??= now;
    record.claims++;
    await delay(slow ? 12000 : 2000);
    record.firstReady ??= now;
    return record;
  }

  const dispatcher = createReviewDispatcher({ queue, workers, meter,
    async reviewPullRequest(job, shouldYield) {
      const record = await start(job);
      const files = Array.from({ length: record.batches }, (_, i) => ({
        filename: 'pr' + record.number + '_' + (i + 1) + '.py', status: 'added', patch: '+value = 1\n'.repeat(600),
      }));
      const result = await reviewPrBatches({ ...job, client: meter.client, state, files, shouldYield, initialTimeoutMs, log() {} });
      if (result.yielded && result.pending) return { yielded: true };
      return { status: result.partial ? 'paused' : 'done', summary: { completed: result.completed } };
    },
    async reviewWorkflowRun(job) {
      await start(job);
      const result = await analyzeCiJobs({ modelClient: meter.client, state, repository, files: [],
        run: { id: job.runId, run_attempt: 1, name: 'ci' + job.runId },
        jobs: [{ id: job.runId, name: 'synthetic-test', conclusion: 'failure' }],
        pr: { head: { sha: 'head' }, base: { sha: 'base' } },
        readLog: async () => ({ chunks: [evidence], available: true }), log() {} });
      return { status: result.pending ? 'paused' : 'done', summary: { completed: result.complete } };
    },
  });
  for (const record of records) events.push({ at: record.at, async run() {
    record.id = await queue.enqueue(record.group === 'ci'
      ? { repository, kind: 'ci', runConclusion: 'failure', runId: record.number }
      : { repository, pullNumber: record.number, headSha: 'head', title: 'Synthetic' });
  } });

  // A synthetic request is an unresolved promise. Drain all actual checkpoint and queue I/O
  // before advancing virtual time, including work started by a released model slot.
  for (let tick = 1000; events.length; tick += 1000) {
    events.sort((a, b) => a.at - b.at);
    while (events[0]?.at <= tick) {
      const event = events.shift();
      now = event.at;
      await event.run();
      await new Promise(resolve => process.once('beforeExit', () => setImmediate(resolve)));
      peakWaiting = Math.max(peakWaiting, meter.client.pressure().waiting);
      events.sort((a, b) => a.at - b.at);
    }
    now = tick;
    if (dispatcher.runtime().activeWorkers < workers) await dispatcher.dispatch();
    peakWorkers = Math.max(peakWorkers, dispatcher.runtime().activeWorkers);
  }
  const stored = new Map((await queue.store.entries()).map(row => [row.id, row]));
  let metered = 0;
  for (const record of records) {
    const row = stored.get(record.id);
    assert.equal(row.status, 'done');
    assert.equal(row.summary.completed, record.batches);
    if (phase2) {
      assert.equal(row.firstStartedAt - row.createdAt, record.firstClaim - record.at);
      assert.equal(row.modelTiming.modelRequests, record.calls);
      if (record.calls === 1) assert.equal(row.modelTiming.modelWaitMs, record.firstRequest - record.firstReady);
    }
    record.finish = row.updatedAt - row.createdAt;
    metered += row.usage.requests;
  }
  assert.equal(metered, successes.length);
  const expected = records.flatMap(r => Array.from({ length: r.batches }, (_, i) => r.number + '/' + (i + 1)));
  assert.deepEqual([...successes].sort(), expected.sort());
  assert.ok(peakWorkers <= workers && peakModel <= limit);
  const groups = {};
  for (const group of ['short', 'long', 'ci']) {
    const subset = records.filter(r => r.group === group);
    groups[group] = { firstClaim: stats(subset.map(r => r.firstClaim - r.at)),
      firstRequest: stats(subset.map(r => r.firstRequest - r.at)), finish: stats(subset.map(r => r.finish)) };
    if (phase2) {
      groups[group].count = subset.length;
      groups[group].firstSlotWait = stats(subset.map(r => r.firstRequest - r.firstReady));
    }
  }
  const calls = records.reduce((total, r) => total + r.calls, 0);
  return { version: root === baseline ? baseVersion : 'candidate', workers, limit, ...groups,
    longPrYields: records.filter(r => r.group === 'long').map(r => r.claims - 1),
    initialTimeoutMs, calls, timeouts: calls - successes.length,
    repeatedSuccesses: successes.length - new Set(successes).size, peakWorkers, peakModel, peakWaiting };
}

const realNow = Date.now;
const results = [];
const configs = phase2 ? [[6,8,240000],[6,10,240000],[6,12,240000],[8,8,240000]]
  : slow ? [[5,8,120000],[5,8,180000],[5,8,210000],[5,8,240000],[6,8,210000],[6,8,240000],[8,8,210000],[8,8,240000]]
  : [[5,8],[6,8],[8,8],[8,10],[8,12]];
const production = phase2 ? [baseline, 6, 8, 240000] : [baseline, 5, 8, 120000];
for (const [root, workers, limit, timeout] of [production, ...configs.map(pair => [process.cwd(), ...pair])]) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'review-queue-replay-'));
  try {
    results.push(await replay(root, workers, limit, directory, timeout));
  } finally {
    Date.now = realNow;
    await fs.rm(directory, { recursive: true, force: true });
  }
}
console.log(JSON.stringify({
  simulation: 'Offline only. Seconds from enqueue. No network, verification or upstream capacity model.',
  load: contention ? '5 PRs x 8 batches, then 12 jobs every 30s starting at 5s (3 short PRs then 1 failed CI run, repeated 3 times).'
    : '5 PRs x 24 batches, then 3 failed CI runs and 6 one-batch PRs at both 5s and 125s.',
  ...(phase2 && { firstSlotWait: 'Seconds from setup completion until first model request starts. No simulated I/O delay.' }),
  timing: slow ? '1s tick, 12s setup, fixed synthetic 45-230s PR and 55s CI durations with deadline and retry.'
    : '1s dispatcher tick, 2s setup per claim, synthetic calls take 20s + (25 * job number + batch number) ms.',
  results,
}, null, 2));
