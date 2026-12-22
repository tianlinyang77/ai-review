export function verificationRetryDecision(job, { limit = 3, baseDelayMs = 60000, now = Date.now() } = {}) {
  const retryCount = Number.isSafeInteger(job?.retryCount) && job.retryCount >= 0 ? job.retryCount + 1 : 1;
  if (retryCount > limit) return { status: 'paused', retryCount, reason: 'verification_retry_exhausted' };
  return {
    status: 'queued',
    retryCount,
    notBefore: now + baseDelayMs * (2 ** (retryCount - 1)),
    reason: 'verification_retry_scheduled',
  };
}

// Cover the 218-minute Dec 18 interruption without occupying a worker between probes.
export function providerRetryDecision(job, failure, retryAt, now = Date.now()) {
  if (failure === 'authentication') return { status: 'paused', reason: 'model_authentication' };
  const providerRetries = job.providerRetries || 0;
  if (providerRetries >= 48) return { status: 'paused', reason: 'provider_retry_exhausted' };
  const delayMs = Math.min(300_000, 30_000 * 2 ** providerRetries);
  return { status: 'queued', reason: 'provider_retry_scheduled', providerRetries: providerRetries + 1,
    notBefore: Math.max(retryAt, now + delayMs) };
}

export function modelTimeoutDecision(job, now = Date.now()) {
  if (job.timeoutRetries) return { status: 'paused', reason: 'model_timeout_exhausted' };
  return { status: 'queued', reason: 'model_timeout_scheduled', timeoutRetries: 1, notBefore: now + 300_000 };
}

// Retain Octokit's request pacing. Installation jobs release their worker while the queue handles retries.
export function reviewOctokitOptions(options) {
  if (!options.auth?.installationId) return options;
  return { ...options, retry: { enabled: false },
    throttle: { onRateLimit: () => false, onSecondaryRateLimit: () => false } };
}

export function githubRetryDecision(job, error, now = Date.now()) {
  const requestError = error?.code === 'snapshot_unavailable' ? error.cause : error;
  if (requestError?.name !== 'HttpError' || !requestError.request) return null;
  const { status, request, response } = requestError;
  const method = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(request.method) ? request.method : 'unknown';
  const headers = response?.headers ?? {};
  const exhausted = headers['x-ratelimit-remaining'] === '0';
  const limited = status === 429 || (status === 403 && (exhausted || headers['retry-after'] ||
    /secondary rate limit/i.test(requestError.message)));
  const unavailable = status === 408 || status >= 500 || status === 0;
  const category = limited ? 'rate_limit' : unavailable ? 'unavailable'
    : ({ 401: 'authentication', 403: 'forbidden', 404: 'not_found' })[status] ?? 'rejected';
  const githubFailure = { category, status, method };
  if (!limited && !unavailable) return { status: 'paused', reason: 'github_request_failed', githubFailure };
  // A failed response to a write does not tell us whether GitHub published it.
  const tokenRefresh = method === 'POST' && /\/app\/installations\/\d+\/access_tokens$/.test(request.url);
  if (!limited && !tokenRefresh && method !== 'GET' && method !== 'HEAD') {
    return { status: 'paused', reason: 'github_write_uncertain', githubFailure };
  }
  const retries = job.githubRetries ?? 0;
  if (retries >= 18) return { status: 'paused', reason: 'github_retry_exhausted', githubFailure };
  const retryAfter = headers['retry-after'];
  const retryAt = /^\d+$/.test(retryAfter) ? now + Number(retryAfter) * 1000 : Date.parse(retryAfter);
  const resetAt = exhausted ? Number(headers['x-ratelimit-reset']) * 1000 : 0;
  return { status: 'queued', reason: 'github_retry_scheduled', githubFailure, githubRetries: retries + 1,
    notBefore: Math.max(now + Math.min(900_000, 60_000 * 2 ** retries), retryAt || 0, resetAt || 0) };
}
