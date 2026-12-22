import { isProviderFailure, reviewErrorCode } from './review-errors.mjs';
import { currentModelTask } from './model-usage.mjs';

const modelWindowMs = 60 * 60 * 1000;

// PR generation, verification and CI share a single upstream in this process.
// A probe is the next real request. Never spend tokens on synthetic health checks.
export function limitModelConcurrency(client, limit = 2, { log = console.log } = {}) {
  const owners = [], waiting = [];
  const observingSince = Date.now();
  const completed = [];
  let retryAt = 0, backoffMs = 0, probing = false;
  const pressure = () => ({ active: owners.length, waiting: waiting.length, retryAt, probing });

  function expireRequests(now) {
    let expired = 0;
    while (expired < completed.length && completed[expired].finishedAt <= now - modelWindowMs) expired++;
    if (expired) completed.splice(0, expired);
  }

  function modelStats() {
    const now = Date.now();
    expireRequests(now);
    const waits = completed.map(item => item.waitMs).sort((a, b) => a - b);
    return {
      modelRequests: completed.length,
      modelTimeouts: completed.filter(item => item.timedOut).length,
      p90ModelWaitSeconds: waits.length ? waits[Math.ceil(waits.length * 0.9) - 1] / 1000 : null,
      modelWindowSeconds: Math.floor(Math.min(modelWindowMs, now - observingSince) / 1000),
    };
  }

  function recordFailure(error, code) {
    error.providerFailure = code === 'authentication' ? 'authentication' : 'unavailable';
    const now = Date.now();
    // Concurrent in-flight failures from one outage count as one backoff step.
    if (!retryAt || probing) backoffMs = Math.min(300_000, backoffMs * 2 || 30_000);
    const delay = code === 'authentication' ? 300_000 : backoffMs;
    retryAt = Math.max(retryAt, now + delay, error.retryAt || 0);
  }

  async function request({ onTransport, ...options }, waitMs) {
    const started = Date.now();
    const event = { stage: options.stage, waitMs, active: owners.length, waiting: waiting.length, code: 'ok' };
    try {
      const result = await client.generateReview(options);
      if (probing) retryAt = backoffMs = 0;
      return result;
    } catch (error) {
      event.code = reviewErrorCode(error);
      if (Number.isInteger(error.status)) event.http = error.status;
      if (isProviderFailure(error)) recordFailure(error, event.code);
      // A live endpoint rejecting this particular input should not serialize unrelated jobs.
      else if (probing && (event.http || error.code === 'incomplete_response')) retryAt = backoffMs = 0;
      throw error;
    } finally {
      const finishedAt = Date.now();
      const measurement = { waitMs, timedOut: event.code === 'timeout' };
      expireRequests(finishedAt);
      completed.push({ finishedAt, ...measurement });
      onTransport?.(measurement);
      log('[Review transport] ' + JSON.stringify({ ...event, requestMs: finishedAt - started, retryAt }));
    }
  }

  const cooldownError = () => Object.assign(new Error('Model cooling down'), {
    code: 'provider_cooldown', providerFailure: 'unavailable',
  });

  function releaseWaiting() {
    if (retryAt > Date.now()) {
      for (const entry of waiting.splice(0)) entry.reject(cooldownError());
      return;
    }
    while (waiting.length && owners.length < (retryAt ? 1 : limit)) {
      // Preserve FIFO within each tier. A task's oldest waiter regains priority as its last slot frees.
      const first = waiting.findIndex(({ task }) => !task || !owners.includes(task));
      const [entry] = waiting.splice(Math.max(0, first), 1);
      owners.push(entry.task);
      entry.resolve();
    }
  }

  async function generateReview(options) {
    const queuedAt = Date.now();
    if (retryAt > queuedAt) throw cooldownError();
    const task = currentModelTask();
    const queued = owners.length >= (retryAt ? 1 : limit);
    if (queued) await new Promise((resolve, reject) => waiting.push({ task, resolve, reject }));
    else owners.push(task);
    try {
      const waitMs = Date.now() - queuedAt;
      probing = Boolean(retryAt);
      if (queued && options.isCurrent) {
        let current;
        try { current = await options.isCurrent(); }
        catch (cause) { throw Object.assign(new Error('Snapshot unavailable', { cause }), { code: 'snapshot_unavailable' }); }
        if (!current) throw Object.assign(new Error('Snapshot changed'), { code: 'snapshot_changed' });
      }
      if (retryAt > Date.now()) throw cooldownError();
      return await request(options, waitMs);
    } finally {
      probing = false;
      owners.splice(owners.indexOf(task), 1);
      releaseWaiting();
    }
  }

  return { ...client, generateReview, pressure, modelStats };
}
