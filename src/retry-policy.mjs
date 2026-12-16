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

// A long outage on Dec 15 lasted over an hour. Space out retries on disk so
// waiting jobs occupy neither a worker nor a model permit.
export function providerRetryDecision(job, failure, retryAt, now = Date.now()) {
  if (failure === 'authentication') return { status: 'paused', reason: 'model_authentication' };
  const providerRetries = job.providerRetries || 0;
  if (providerRetries >= 24) return { status: 'paused', reason: 'provider_retry_exhausted' };
  const delayMs = Math.min(300_000, 30_000 * 2 ** providerRetries);
  return { status: 'queued', reason: 'provider_retry_scheduled', providerRetries: providerRetries + 1,
    notBefore: Math.max(retryAt, now + delayMs) };
}
