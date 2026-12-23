import fs from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';

const assetFiles = new Map([
  ['/', ['../public/next/index.html', 'text/html; charset=utf-8']],
  ['/next/', ['../public/next/index.html', 'text/html; charset=utf-8']],
  ['/legacy/', ['../public/index.html', 'text/html; charset=utf-8']],
  ['/next/mark.svg', ['../public/next/mark.svg', 'image/svg+xml']],
  ['/next/base.css', ['../public/next/base.css', 'text/css; charset=utf-8']],
  ['/next/dashboard.css', ['../public/next/dashboard.css', 'text/css; charset=utf-8']],
  ['/next/dashboard.js', ['../public/next/dashboard.js', 'text/javascript; charset=utf-8']],
  ['/dashboard.css', ['../public/dashboard.css', 'text/css; charset=utf-8']],
  ['/dashboard.js', ['../public/dashboard.js', 'text/javascript; charset=utf-8']],
]);

const statusLabels = {
  queued: '等待中',
  running: '审查中',
  paused: '需处理',
  done: '已完成',
  skipped: '已跳过',
  stale: '已过期',
};

const reasonLabels = {
  first_attempt_succeeded: '首次运行已通过，无需回填',
  verification_retry_scheduled: '等待自动复核',
  worker_error: '任务执行异常',
  provider_retry_scheduled: '模型通道异常，等待自动续审',
  model_timeout_scheduled: '模型请求超时，等待自动续审',
  model_timeout_exhausted: '模型请求超时，重试次数已用尽',
  github_retry_scheduled: '等待自动重试',
  github_retry_exhausted: '重试次数已用尽',
  github_request_failed: '请求失败，已暂停',
  github_write_uncertain: '写入结果待核实',
  review_followup_failed: '审查已发布，后续处理失败',
  pr_yielded: '大 PR 已保存进度，排队续审',
  provider_retry_exhausted: '模型通道重试次数已用尽',
  model_authentication: '模型鉴权或权限失败',
  model_not_configured: '模型尚未配置',
  upstream_sync_pr: '上游同步任务',
  repository_not_allowed: '仓库未启用',
  run_attempt_changed_or_unfinished: '工作流状态已变化',
  run_not_eligible: '工作流无需分析',
  cancelled_without_failed_jobs: '未发现失败任务',
  insufficient_run_identity: '无法关联到 PR',
  ambiguous_pr_match: '匹配到多个 PR',
  no_exact_pr_match: '未匹配到当前 PR',
  already_active: '任务已在执行',
  stale_or_ineligible_pr: 'PR 已更新或不再适用',
  verification_retry_exhausted: '复核重试次数已用尽',
};

const githubFailures = new Map([
  ['rate_limit', '限流'], ['unavailable', '暂时不可用'], ['authentication', '鉴权失败'],
  ['forbidden', '访问受限'], ['not_found', '未找到资源'], ['rejected', '拒绝请求'],
]);

const visibleStatuses = Object.keys(statusLabels);
const activeRankingStatuses = new Set(['queued', 'running', 'paused', 'done']);
const rankingWindowDays = 7;
const rankingWindowMs = rankingWindowDays * 24 * 60 * 60 * 1000;
const usageSeriesDays = 30;
const usageRepositoryLimit = 10;
const dayMs = 24 * 60 * 60 * 1000;
const hourMs = dayMs / 24;
const shanghaiOffset = 8 * hourMs;
const usageFields = ['requests', 'inputTokens', 'outputTokens', 'reasoningTokens', 'totalTokens'];

function reasonLabel(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(reasonLabels, value)
    ? reasonLabels[value] : null;
}

function safeRepository(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)
    ? value
    : 'unknown/unknown';
}

function safeInteger(value, fallback = 0) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function safeTimestamp(value) {
  return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
}

function changedAt(row) {
  const value = Number.isFinite(row?.updatedAt) ? row.updatedAt : row?.createdAt;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function jobKind(row) {
  return row?.kind === 'ci' ? 'ci' : 'pr';
}

function jobProgress(summary) {
  summary ??= {};
  const batches = safeInteger(summary.batches);
  const completed = Math.min(safeInteger(summary.completed), batches || Number.MAX_SAFE_INTEGER);
  return {
    completed,
    total: batches,
    findings: safeInteger(summary.findings),
    failures: safeInteger(summary.failures),
  };
}

function attentionExplanation(job, status) {
  let reason = reasonLabel(job.reason);
  if (job.reason === 'review_followup_failed') return {
    reason, nextStep: '请核对 CI 回填和进度评论，不要重复发布代码审查。', category: job.githubFailure ? 'githubError' : 'other',
  };
  if (reason && job.reason.startsWith('github_')) {
    const category = githubFailures.get(job.githubFailure?.category);
    reason = `GitHub${category ? ' ' + category : ''} · ${reason}`;
    if (status !== 'paused') return { reason, nextStep: null };
    const nextStep = job.reason === 'github_write_uncertain'
      ? '请先在 GitHub 核对是否已写入审查结果，避免重复发布。'
      : '请核对 GitHub 服务、仓库权限和当前版本，再决定是否恢复任务。';
    return { reason, nextStep, category: 'githubError' };
  }
  if (status !== 'paused') return { reason, nextStep: null };
  if (['provider_retry_exhausted', 'model_timeout_exhausted', 'model_authentication', 'model_not_configured'].includes(job.reason)) return {
    reason, nextStep: '请先确认模型服务与配置可用，再决定是否恢复任务。', category: 'modelError',
  };
  if (job.reason === 'verification_retry_exhausted') return {
    reason, nextStep: '检查服务端任务日志后再决定是否重试。', category: 'verificationExhausted',
  };
  if (job.reason === 'worker_error') return {
    reason, nextStep: '请检查服务端任务日志，确认异常发生的位置。', category: 'workerError',
  };
  if (reason) return {
    reason, nextStep: '检查任务状态与服务端日志。', category: 'other',
  };
  const summary = job.summary && typeof job.summary === 'object' ? job.summary : {};
  if (jobKind(job) === 'ci' && safeInteger(summary.unfinished) > 0) return {
    reason: `CI 分析有 ${safeInteger(summary.unfinished)} 项未完成`,
    nextStep: '检查对应工作流和服务端任务日志；并非仍在排队。', category: 'ciUnfinished',
  };
  if (jobKind(job) === 'pr' && safeInteger(summary.failures) > 0) return {
    reason: `PR 审查有 ${safeInteger(summary.failures)} 个失败批次`,
    nextStep: '需查服务端任务日志确认失败原因；不等于发现代码缺陷。', category: 'prFailed',
  };
  if (jobKind(job) === 'pr' && safeInteger(summary.pending) > 0) return {
    reason: `PR 审查有 ${safeInteger(summary.pending)} 个批次未完成`,
    nextStep: '检查任务是否可继续或需要重试；并非队列等待。', category: 'prPending',
  };
  return { reason: '暂停原因未记录', nextStep: '需查服务端任务日志；历史记录无法推断具体原因。', category: 'other' };
}

function taskTiming(job, now, liveTimings) {
  if (!job.timingTracked) return null;
  const model = liveTimings?.get(job.id) ?? job.modelTiming;
  const readyAt = Math.max(job.queuedAt, job.notBefore ?? 0);
  const activeMs = job.status === 'running' ? Math.max(0, now - job.startedAt) : 0;
  return {
    firstWaitSeconds: job.firstStartedAt ? Math.max(0, job.firstStartedAt - job.createdAt) / 1000 : null,
    queuedSeconds: job.status === 'queued' && readyAt <= now ? (now - readyAt) / 1000 : null,
    executionSeconds: job.firstStartedAt && job.executionMs !== null ? ((job.executionMs ?? 0) + activeMs) / 1000 : null,
    modelWaitSeconds: model?.modelRequests ? model.modelWaitMs / 1000 : null,
    modelRequests: model?.modelRequests ?? 0,
    modelTimeouts: model?.modelTimeouts ?? 0,
  };
}

function latencySummary(rows, now, modelStats) {
  const byHour = Array.from({ length: 24 }, () => []);
  let waitingFirst = 0, oldestFirstWaitSeconds = null;
  for (const job of rows) {
    if (!job.timingTracked || jobKind(job) !== 'pr') continue;
    if (job.firstStartedAt > now - dayMs && job.firstStartedAt <= now) {
      // Keep the existing first-claim window (start, end] at every hourly boundary.
      const index = 23 - Math.floor((now - job.firstStartedAt) / hourMs);
      byHour[index].push(Math.max(0, job.firstStartedAt - job.createdAt) / 1000);
    } else if (!job.firstStartedAt && job.status === 'queued' && !(job.notBefore > now)) {
      waitingFirst++;
      oldestFirstWaitSeconds = Math.max(oldestFirstWaitSeconds ?? 0, (now - job.createdAt) / 1000);
    }
  }
  const hourly = byHour.map((waits, index) => {
    waits.sort((a, b) => a - b);
    const start = now - dayMs + index * hourMs;
    return {
      startAt: new Date(start).toISOString(), endAt: new Date(start + hourMs).toISOString(),
      firstStarts: waits.length, p90FirstWaitSeconds: waits[Math.ceil(waits.length * 0.9) - 1] ?? null,
    };
  });
  const { firstStarts, p90FirstWaitSeconds } = hourly.at(-1);
  return { waitingFirst, oldestFirstWaitSeconds, firstStarts, hourly,
    p50FirstWaitSeconds: byHour.at(-1)[Math.ceil(firstStarts * 0.5) - 1] ?? null, p90FirstWaitSeconds,
    ...modelStats };
}

function publicJob(job, now, liveProgress, liveTimings) {
  const repository = safeRepository(job.repository);
  const kind = jobKind(job);
  const status = visibleStatuses.includes(job.status) ? job.status : 'paused';
  const number = kind === 'pr' ? safeInteger(job.pullNumber) : safeInteger(job.runId);
  const href = number
    ? `https://github.com/${repository}/${kind === 'pr' ? `pull/${number}` : `actions/runs/${number}`}`
    : `https://github.com/${repository}`;
  const stamp = changedAt(job);
  const createdAt = safeTimestamp(job.createdAt);
  const progress = kind === 'pr' && status === 'running' ? liveProgress?.get(job.id) : null;
  const attention = attentionExplanation(job, status);
  const retries = {
    github: safeInteger(job.githubRetries), timeout: safeInteger(job.timeoutRetries),
    provider: safeInteger(job.providerRetries),
    // The last verification decision increments retryCount without scheduling another retry.
    verification: Math.max(0, safeInteger(job.retryCount) - (job.reason === 'verification_retry_exhausted' ? 1 : 0)),
  };
  return {
    repository,
    kind,
    reference: number ? (kind === 'pr' ? `PR #${number}` : `Run ${number}`) : (kind === 'pr' ? 'PR' : 'CI Run'),
    href,
    status,
    statusLabel: statusLabels[status],
    reason: attention.reason,
    nextStep: attention.nextStep,
    createdAt,
    updatedAt: safeTimestamp(stamp),
    retryAt: safeTimestamp(job.notBefore),
    retries: Object.values(retries).some(Boolean) ? retries : undefined,
    yielded: status === 'queued' && job.reason === 'pr_yielded',
    timing: taskTiming(job, now, liveTimings),
    elapsedSeconds: createdAt ? Math.max(0, Math.round((now - job.createdAt) / 1000)) : null,
    ageSeconds: stamp ? Math.max(0, Math.round((now - stamp) / 1000)) : null,
    progress: jobProgress(progress ?? job.summary),
  };
}

function rankingRows(rows, now) {
  return rows.filter(row => {
    const stamp = changedAt(row);
    return stamp > 0 && stamp <= now && now - stamp <= rankingWindowMs;
  });
}

function activeRepositoryRanking(rows, now) {
  const repositories = new Map();
  for (const row of rankingRows(rows, now)) {
    if (!activeRankingStatuses.has(row.status)) continue;
    const repository = safeRepository(row.repository);
    if (repository === 'unknown/unknown') continue;
    const current = repositories.get(repository) || { repository, tasks: 0, pr: 0, ci: 0, latestAt: 0 };
    current.tasks++;
    current[jobKind(row)]++;
    current.latestAt = Math.max(current.latestAt, changedAt(row));
    repositories.set(repository, current);
  }
  return [...repositories.values()]
    .sort((left, right) => right.tasks - left.tasks || right.latestAt - left.latestAt || left.repository.localeCompare(right.repository))
    .slice(0, 8)
    .map(item => ({
      repository: item.repository,
      href: `https://github.com/${item.repository}`,
      tasks: item.tasks,
      pr: item.pr,
      ci: item.ci,
      lastActiveAt: safeTimestamp(item.latestAt),
      ageSeconds: Math.max(0, Math.round((now - item.latestAt) / 1000)),
    }));
}

function usageValue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function emptyUsage() {
  const counters = { jobs: 0 };
  for (const field of usageFields) counters[field] = 0;
  return counters;
}

function addUsage(counters, usage) {
  counters.jobs++;
  for (const field of usageFields) {
    counters[field] = Math.min(Number.MAX_SAFE_INTEGER, counters[field] + usageValue(usage[field]));
  }
}

// Only jobs where the provider reported at least one request carry metering data.
// Everything else (skipped, stale, pre-metering runs) is excluded from token sums.
function meteredUsage(row) {
  const usage = row?.usage;
  return usage && usageValue(usage.requests) > 0 ? usage : null;
}

function activityBucket(start, end) {
  return {
    startAt: new Date(start).toISOString(), endAt: new Date(end).toISOString(),
    received: 0, pr: 0, ci: 0, done: 0, findings: 0, paused: 0, ...emptyUsage(),
  };
}

function rollingBuckets(now, count, width) {
  const start = now - count * width;
  const buckets = Array.from({ length: count }, (_, i) =>
    activityBucket(start + i * width, start + (i + 1) * width));
  // Internal boundaries belong to the next bucket. Include now in the last one.
  return { buckets, at: stamp => buckets[Math.min(count - 1, Math.floor((stamp - start) / width))] };
}

function shanghaiMonth(stamp) {
  const date = new Date(stamp + shanghaiOffset);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

function monthlyBuckets(rows, now) {
  let earliest = now;
  for (const row of rows) {
    if (row.createdAt > 0 && row.createdAt < earliest) earliest = row.createdAt;
    const stamp = changedAt(row);
    if (stamp && stamp < earliest) earliest = stamp;
  }
  const first = shanghaiMonth(earliest);
  const last = shanghaiMonth(now);
  const monthStart = month => Date.UTC(Math.floor(month / 12), month % 12, 1) - shanghaiOffset;
  const buckets = [];
  for (let month = first; month <= last; month++) {
    buckets.push(activityBucket(monthStart(month), month === last ? now : monthStart(month + 1)));
  }
  return { buckets, at: stamp => buckets[shanghaiMonth(stamp) - first] };
}

function activitySummary(rows, now) {
  const periods = {
    last24h: rollingBuckets(now, 24, hourMs),
    last7d: rollingBuckets(now, rankingWindowDays, dayMs),
    last30d: rollingBuckets(now, usageSeriesDays, dayMs),
    all: monthlyBuckets(rows, now),
  };
  const activity = {};
  const windows = {};
  for (const [name, { buckets, at }] of Object.entries(periods)) {
    const repositories = new Set();
    let donePr = 0;
    for (const row of rows) {
      const kind = jobKind(row);
      const arrival = row.createdAt > 0 && row.createdAt <= now && at(row.createdAt);
      if (arrival) {
        arrival.received++;
        arrival[kind]++;
        const repository = safeRepository(row.repository);
        if (repository !== 'unknown/unknown') repositories.add(repository);
      }
      const stamp = changedAt(row);
      const update = stamp && stamp <= now && at(stamp);
      if (!update) continue;
      if (row.status === 'done') {
        update.done++;
        if (kind === 'pr') {
          donePr++;
          update.findings += safeInteger(row.summary?.findings);
        }
      } else if (row.status === 'paused') update.paused++;
      const usage = meteredUsage(row);
      if (usage) addUsage(update, usage);
    }
    const totals = { received: 0, pr: 0, ci: 0, done: 0, findings: 0, paused: 0 };
    const usage = emptyUsage();
    for (const bucket of buckets) {
      for (const field of Object.keys(totals)) totals[field] += bucket[field];
      for (const field of Object.keys(usage)) usage[field] = Math.min(Number.MAX_SAFE_INTEGER, usage[field] + bucket[field]);
    }
    activity[name] = {
      ...totals, repositories: repositories.size, donePr, doneCi: totals.done - donePr,
      buckets: buckets.map(({ jobs, reasoningTokens, ...bucket }) => bucket),
    };
    if (name !== 'all') windows[name] = usage;
  }
  return { activity, windows };
}

// Daily buckets are UTC calendar days, matching the timestamps stored in state
// and the container clock. Rows outside the window are dropped, not merged.
function dailyUsageSeries(rows, now) {
  const todayStart = Math.floor(now / dayMs) * dayMs;
  const buckets = new Map();
  for (let offset = usageSeriesDays - 1; offset >= 0; offset--) {
    const date = new Date(todayStart - offset * dayMs).toISOString().slice(0, 10);
    buckets.set(date, { date, ...emptyUsage(), pr: 0, ci: 0 });
  }
  for (const row of rows) {
    const usage = meteredUsage(row);
    if (!usage) continue;
    const stamp = changedAt(row);
    if (!stamp || stamp > now) continue;
    const bucket = buckets.get(new Date(stamp).toISOString().slice(0, 10));
    if (!bucket) continue;
    addUsage(bucket, usage);
    bucket[jobKind(row)]++;
  }
  return { days: usageSeriesDays, buckets: [...buckets.values()] };
}

// Lifetime aggregates stay independent of the ranking window so the console can
// show a running total that never drops when individual rows age out.
function usageSummary(rows, now, windows) {
  const overall = emptyUsage();
  const byKind = new Map();
  const byRepository = new Map();
  let firstAt = 0;
  let lastAt = 0;
  for (const row of rows) {
    const usage = meteredUsage(row);
    if (!usage) continue;
    const stamp = changedAt(row);
    if (!stamp || stamp > now) continue;
    addUsage(overall, usage);
    const kind = jobKind(row);
    const kindCounters = byKind.get(kind) || emptyUsage();
    addUsage(kindCounters, usage);
    byKind.set(kind, kindCounters);
    const repository = safeRepository(row.repository);
    if (repository !== 'unknown/unknown') {
      const repositoryCounters = byRepository.get(repository) || emptyUsage();
      addUsage(repositoryCounters, usage);
      byRepository.set(repository, repositoryCounters);
    }
    if (!firstAt || stamp < firstAt) firstAt = stamp;
    if (stamp > lastAt) lastAt = stamp;
  }
  return {
    ...overall,
    tokensPerRequest: overall.requests ? Math.round(overall.totalTokens / overall.requests) : 0,
    firstAt: safeTimestamp(firstAt),
    lastAt: safeTimestamp(lastAt),
    kinds: ['pr', 'ci'].map(kind => ({ kind, ...(byKind.get(kind) || emptyUsage()) })),
    repositories: [...byRepository.entries()]
      .map(([repository, counters]) => ({ repository, href: `https://github.com/${repository}`, ...counters }))
      .sort((left, right) => right.totalTokens - left.totalTokens || right.requests - left.requests || left.repository.localeCompare(right.repository))
      .slice(0, usageRepositoryLimit),
    windows,
    daily: dailyUsageSeries(rows, now),
  };
}

function tokenUsageRanking(rows, now) {
  const repositories = new Map();
  let trackedJobs = 0;
  const totals = { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
  for (const row of rankingRows(rows, now)) {
    const usage = meteredUsage(row);
    if (!usage) continue;
    const repository = safeRepository(row.repository);
    if (repository === 'unknown/unknown') continue;
    trackedJobs++;
    const current = repositories.get(repository) || { repository, jobs: 0,
      requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0 };
    current.jobs++;
    for (const field of Object.keys(totals)) {
      const value = usageValue(usage[field]);
      current[field] = Math.min(Number.MAX_SAFE_INTEGER, current[field] + value);
      totals[field] = Math.min(Number.MAX_SAFE_INTEGER, totals[field] + value);
    }
    repositories.set(repository, current);
  }
  return {
    windowDays: rankingWindowDays,
    trackedJobs,
    ...totals,
    repositories: [...repositories.values()]
      .sort((left, right) => right.totalTokens - left.totalTokens || right.requests - left.requests || left.repository.localeCompare(right.repository))
      .slice(0, 8)
      .map(item => ({ ...item, href: `https://github.com/${item.repository}` })),
  };
}

export function dashboardAuthorized(request, configuredToken) {
  if (!configuredToken) return false;
  const header = request.headers.authorization || '';
  const candidate = header.startsWith('Bearer ') ? header.slice(7) : '';
  const expected = Buffer.from(configuredToken);
  const actual = Buffer.from(candidate);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export async function createDashboardSnapshot({
  queue,
  liveProgress,
  liveTimings,
  modelStats = { modelRequests: 0, modelTimeouts: 0, p90ModelWaitSeconds: null, modelWindowSeconds: 0 },
  activeWorkers = 0,
  recoveryActive = false,
  modelPressure,
  queueWorkers = 0,
  modelConcurrency = 0,
  model = null,
  apiFormat = null,
  modelConfigured = false,
  now = Date.now(),
  uptimeSeconds = process.uptime(),
}) {
  const rows = (await queue.store.entries())
    .sort((left, right) => changedAt(right) - changedAt(left));
  const counts = Object.fromEntries(visibleStatuses.map(status => [status, 0]));
  for (const row of rows) counts[visibleStatuses.includes(row.status) ? row.status : 'paused']++;
  const activeJobs = rows.filter(row => row.status === 'running' || row.status === 'queued')
    .sort((a, b) => a.status === b.status ? a.createdAt - b.createdAt : a.status === 'running' ? -1 : 1)
    .map(job => publicJob(job, now, liveProgress, liveTimings));
  const repositories = new Set(rows.map(row => safeRepository(row.repository)).filter(value => value !== 'unknown/unknown'));
  const { activity, windows } = activitySummary(rows, now);
  const usage = usageSummary(rows, now, windows);
  const attentionSummary = { ciUnfinished: 0, prFailed: 0, prPending: 0, workerError: 0, verificationExhausted: 0,
    githubError: 0, modelError: 0, other: 0 };
  for (const row of rows) {
    if (row.status !== 'paused') continue;
    attentionSummary[attentionExplanation(row, 'paused').category]++;
  }

  return {
    generatedAt: new Date(now).toISOString(),
    service: {
      status: modelConfigured && !modelPressure?.retryAt ? 'healthy' : 'attention',
      statusLabel: !modelConfigured ? '模型未配置' : modelPressure?.retryAt ? '模型通道恢复中' : '服务正常',
      uptimeSeconds: Math.max(0, Math.round(uptimeSeconds)),
      automaticPrReview: true,
      ciFailureReview: true,
    },
    totals: {
      pending: counts.queued,
      running: counts.running,
      attention: counts.paused,
      completed24h: activity.last24h.done,
      repositories: repositories.size,
      all: rows.length,
    },
    runtime: {
      activeWorkers: safeInteger(activeWorkers),
      recoveryActive, modelPressure,
      queueWorkers: safeInteger(queueWorkers),
      modelConcurrency: safeInteger(modelConcurrency),
      model: typeof model === 'string' && model ? model.slice(0, 100) : null,
      apiFormat: typeof apiFormat === 'string' && apiFormat ? apiFormat.slice(0, 60) : null,
      modelConfigured: Boolean(modelConfigured),
    },
    usage: {
      windowDays: usageSeriesDays,
      ...usage,
    },
    rankings: {
      windowDays: rankingWindowDays,
      activeRepositories: activeRepositoryRanking(rows, now),
      tokenUsage: tokenUsageRanking(rows, now),
    },
    counts,
    attentionSummary,
    latency: latencySummary(rows, now, modelStats),
    activity,
    activeJobs,
    jobs: rows.slice(0, 50).map(job => publicJob(job, now, liveProgress, liveTimings)),
    attentionJobs: rows.filter(job => job.status === 'paused').map(job => publicJob(job, now)),
  };
}

export async function loadDashboardAssets() {
  const assets = new Map();
  for (const [pathname, [relativePath, contentType]] of assetFiles) {
    assets.set(pathname, {
      body: await fs.readFile(new URL(relativePath, import.meta.url)),
      contentType,
    });
  }
  return assets;
}

export function dashboardHeaders(contentType) {
  return {
    'cache-control': 'no-store',
    'content-type': contentType,
    'content-security-policy': "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
  };
}
