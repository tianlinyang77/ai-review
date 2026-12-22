import http from 'node:http';
import fs from 'node:fs/promises';
import { createDashboardSnapshot, dashboardHeaders, loadDashboardAssets } from '../src/dashboard.mjs';

const assets = await loadDashboardAssets();
for (const path of ['/', '/next/']) {
  const page = assets.get(path);
  page.body = page.body.toString().replace('<body', '<body data-preview="true"');
}
const previewHeaders = contentType => ({
  ...dashboardHeaders(contentType),
  'content-security-policy': dashboardHeaders(contentType)['content-security-policy']
    .replace("style-src 'self'", "style-src 'self' 'unsafe-inline'")
    .replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
});
const minute = 60_000;
const repositories = [
  'vllm-plugin-das', 'inference-cookbook-das', 'pytorch-das', 'sglang-das', 'verl-das', 'Megatron-LM-das',
].map(name => `HYGON-AI/${name}`);

function sampleHistory(now) {
  // A fixed seed keeps chart and ranking comparisons reproducible on refresh.
  let seed = 20261217;
  const pick = limit => {
    seed = seed * 16807 % 2147483647;
    return seed % limit;
  };
  const rows = [];
  const hourly = [2, 1, 1, 1, 1, 1, 2, 3, 5, 8, 11, 8, 4, 7, 10, 13, 11, 7, 5, 8, 7, 5, 4, 2];
  for (let hour = 30 * 24 - 1; hour >= 0; hour--) {
    const end = now - hour * 60 * minute;
    const beijing = new Date(end + 8 * 60 * minute);
    const weekend = [0, 6].includes(beijing.getUTCDay());
    const volume = hourly[beijing.getUTCHours()] + pick(4) - 1;
    const count = Math.max(1, weekend ? Math.round(volume / 2) : volume);
    for (let i = 0; i < count; i++) {
      const repository = repositories[Math.min(pick(repositories.length), pick(repositories.length))];
      const kind = pick(5) < 3 ? 'pr' : 'ci';
      // Keep one completed task per hour. Longer reviews can span two chart buckets.
      const updatedAt = end - (3 + pick(i === 0 ? 30 : 55)) * minute;
      const createdAt = updatedAt - (1 + pick(25)) * minute;
      if (i > 0 && pick(10) === 0) {
        const outcome = kind === 'pr' ? { status: 'skipped', reason: 'upstream_sync_pr' }
          : { status: 'stale', reason: 'run_attempt_changed_or_unfinished' };
        rows.push({ repository, kind, createdAt, updatedAt, ...outcome });
        continue;
      }
      const batches = 1 + pick(8);
      const requests = kind === 'pr' ? batches + pick(4) : 1 + pick(3);
      const inputTokens = requests * (1800 + pick(7200));
      const outputTokens = requests * (300 + pick(1100));
      const firstStartedAt = createdAt + Math.min((updatedAt - createdAt) * 0.8, requests * (volume >= 10 ? 31000 : 4200));
      rows.push({
        repository, kind, status: 'done', createdAt, updatedAt,
        timingTracked: true, queuedAt: createdAt, firstStartedAt, executionMs: updatedAt - firstStartedAt,
        modelTiming: { modelRequests: requests, modelTimeouts: 0, modelWaitMs: requests * 870 },
        summary: kind === 'pr' ? { batches, completed: batches, findings: pick(2) ? 0 : 1 + pick(3) } : {},
        usage: { requests, inputTokens, outputTokens, reasoningTokens: Math.floor(outputTokens * 0.6),
          totalTokens: inputTokens + outputTokens },
      });
    }
  }
  return rows;
}

function sampleJobs(now, activeWorkers, count) {
  const rows = sampleHistory(now);
  rows.push(
    { repository: repositories[0], kind: 'pr', status: 'paused', createdAt: now - 47 * minute,
      updatedAt: now - 12 * minute, reason: 'model_timeout_exhausted', timeoutRetries: 1 },
    { repository: repositories[1], kind: 'ci', status: 'paused', createdAt: now - 81 * minute,
      updatedAt: now - 68 * minute, summary: { unfinished: 2 } },
    { repository: repositories[2], kind: 'pr', status: 'paused', createdAt: now - 180 * minute,
      updatedAt: now - 164 * minute, reason: 'github_write_uncertain', githubFailure: { category: 'unavailable' } },
  );
  for (let i = 0; i < count; i++) {
    const kind = i % 3 === 1 ? 'ci' : 'pr';
    const running = i < activeWorkers;
    const job = {
      repository: repositories[i % repositories.length], kind, status: running ? 'running' : 'queued',
      createdAt: now - (count - i) * minute, timingTracked: true,
    };
    job.queuedAt = job.createdAt;
    if (running) {
      job.firstStartedAt = job.startedAt = job.updatedAt = job.createdAt + (i + 1) * 31000;
      job.modelTiming = { modelRequests: 7 - i, modelTimeouts: i === 0 ? 1 : 0, modelWaitMs: 13100 - i * 4000 };
      if (kind === 'pr') job.summary = { completed: 5 - i, batches: 8 + i };
    } else if (i === activeWorkers || i === 5) {
      job.firstStartedAt = job.createdAt + 24000;
      job.queuedAt = job.updatedAt = now - minute;
      job.executionMs = job.updatedAt - job.firstStartedAt;
      job.modelTiming = { modelRequests: 4, modelTimeouts: i === 5 ? 0 : 1, modelWaitMs: 9800 };
      if (i === 5) {
        job.reason = 'pr_yielded';
        job.yieldedAt = job.queuedAt;
        job.summary = { completed: 3, batches: 12 };
      } else {
        job.reason = 'github_retry_scheduled';
        job.githubFailure = { category: 'rate_limit' };
        job.githubRetries = 1;
        job.notBefore = now + 2 * minute;
      }
    }
    rows.push(job);
  }
  rows.forEach((job, i) => {
    if (job.kind === 'pr') job.pullNumber = 100 + i;
    else job.runId = 34800000000 + i;
  });
  return rows;
}

async function sampleSnapshot(state) {
  const now = Date.now();
  const busy = state === 'busy';
  const cooldown = state === 'cooldown';
  const activeWorkers = state === 'empty' || cooldown ? 0 : 4;
  const rows = state === 'empty' ? [] : sampleJobs(now, activeWorkers, busy ? 60 : 10);
  const snapshot = await createDashboardSnapshot({
    queue: { store: { entries: async () => rows } }, now, uptimeSeconds: cooldown ? 480 : 293820 + process.uptime(),
    activeWorkers, queueWorkers: 6, modelConcurrency: 8,
    modelStats: {
      modelWindowSeconds: cooldown ? 480 : 3600,
      modelRequests: rows.length ? 128 : 0, modelTimeouts: rows.length ? 2 : 0,
      p90ModelWaitSeconds: rows.length ? (busy ? 34 : 2.4) : null,
    },
    modelPressure: { active: busy ? 8 : activeWorkers ? 6 : 0, waiting: busy ? 4 : 0,
      retryAt: cooldown ? now + 2 * minute : 0, probing: false },
    model: 'GLM-5.3-Flash', apiFormat: 'openai-chat', modelConfigured: true,
  });
  // Demo identifiers must never lead viewers to unrelated real PRs or CI runs.
  for (const job of [...snapshot.jobs, ...snapshot.attentionJobs, ...snapshot.activeJobs]) {
    job.href = `https://github.com/${job.repository}`;
  }
  return snapshot;
}

const portIndex = process.argv.indexOf('--port');
const port = portIndex >= 0 ? Number.parseInt(process.argv[portIndex + 1], 10) : 4173;
const referenceIndex = process.argv.indexOf('--reference');
const reference = referenceIndex >= 0 ? await fs.readFile(process.argv[referenceIndex + 1]) : null;
const server = http.createServer(async (request, response) => {
  const { pathname, searchParams } = new URL(request.url || '/', 'http://localhost');
  if (request.method === 'GET' && pathname === '/api/dashboard') {
    const state = searchParams.get('state');
    const headers = previewHeaders('application/json; charset=utf-8');
    if (state === 'unauthorized') {
      response.writeHead(401, { ...headers, 'www-authenticate': 'Bearer' });
      response.end(JSON.stringify({ error: 'unauthorized' }));
    } else if (state === 'error') {
      response.writeHead(500, headers);
      response.end(JSON.stringify({ error: 'dashboard_unavailable' }));
    } else {
      const snapshot = await sampleSnapshot(state);
      response.writeHead(200, headers);
      response.end(JSON.stringify(snapshot));
    }
    return;
  }
  if (request.method === 'GET' && pathname === '/qa-reference.png' && reference) {
    response.writeHead(200, previewHeaders('image/png'));
    response.end(reference);
    return;
  }
  if (request.method === 'GET' && pathname === '/qa-compare' && reference) {
    response.writeHead(200, previewHeaders('text/html; charset=utf-8'));
    response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>AI Review visual QA</title>
      <style>body{margin:0;padding:24px;background:#e6e1d4;color:#1a1a1a;font:14px Arial,sans-serif}h1{margin:0 0 18px}section{margin:0 auto 24px;max-width:1280px;background:#f8f6f1;border-radius:20px;overflow:hidden}h2{margin:0;padding:16px 20px;border-bottom:1px solid #e6e1d4;font-size:14px}img{display:block;width:100%;height:auto}iframe{display:block;width:100%;height:1200px;border:0}</style></head>
      <body><h1>AI Review visual QA</h1><section><h2>Source style reference</h2><img src="/qa-reference.png" alt="Source style reference"></section>
      <section><h2>Rendered implementation</h2><iframe src="/" title="Rendered AI Review dashboard"></iframe></section></body></html>`);
    return;
  }
  const asset = request.method === 'GET' ? assets.get(pathname) : null;
  if (asset) {
    response.writeHead(200, previewHeaders(asset.contentType));
    response.end(asset.body);
    return;
  }
  response.writeHead(404, dashboardHeaders('text/plain; charset=utf-8'));
  response.end('Not found');
});

server.listen(port, '127.0.0.1', () => console.log(`Dashboard preview listening on http://127.0.0.1:${server.address().port}`));
