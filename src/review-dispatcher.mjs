import { hasReportedUsage } from './model-usage.mjs';
import { githubRetryDecision, providerRetryDecision, verificationRetryDecision } from './retry-policy.mjs';

const isRecovery = job => job.kind === 'ci' && job.runConclusion === 'success';
const isFirstPr = job => job.kind !== 'ci' && !job.updatedAt;

export function createReviewDispatcher({ queue, workers, meter, reviewPullRequest, reviewWorkflowRun, verificationRetry }) {
  let busy = false, active = 0, recovering = false;
  let preferFirst = true;
  const liveTimings = new Map();
  const pressure = meter.client.pressure;
  const runtime = () => ({ activeWorkers: active, recoveryActive: recovering, modelPressure: pressure(),
    modelStats: meter.client.modelStats(), liveTimings: new Map([...liveTimings].map(([id, timing]) => [id, timing()])) });

  const hasWaitingReview = async () => Boolean(await queue.next(Date.now(), job => !isRecovery(job) && !job.updatedAt));

  async function processJob(job) {
    const scope = meter.createScope(job.usage, job.modelTiming);
    liveTimings.set(job.id, scope.timing);
    let result;
    try {
      result = await scope.run(() => job.kind === 'ci' ? reviewWorkflowRun(job)
        : reviewPullRequest(job, hasWaitingReview));
    } catch (error) {
      if (error.providerFailure) result = { providerFailure: error.providerFailure };
      else {
        result = githubRetryDecision(job, error) ?? { status: 'paused', reason: 'worker_error' };
        console.error('[Review queue] ' + JSON.stringify({ job: job.id, kind: job.kind ?? 'pr',
          reason: result.reason, ...result.githubFailure, retryAt: result.notBefore }));
      }
    }
    const { providerFailure, yielded, ...outcome } = result;
    if (providerFailure) Object.assign(outcome, providerRetryDecision(job, providerFailure, pressure().retryAt));
    else if (yielded) Object.assign(outcome, { status: 'queued', yieldedAt: Date.now(), reason: 'pr_yielded' });
    else if (result.status === 'retry') Object.assign(outcome, verificationRetryDecision(job, verificationRetry));
    const usage = scope.snapshot();
    const { status, ...fields } = outcome;
    const recorded = { modelTiming: scope.timing() };
    if (hasReportedUsage(usage)) recorded.usage = usage;
    try { await queue.update(job, status, { ...fields, ...recorded }); }
    catch (error) {
      console.error(`[Review queue] write failed error=${error.name}`);
      await queue.update(job, 'paused', { reason: 'worker_error', ...recorded });
    }
  }

  async function dispatch() {
    if (busy) return;
    busy = true;
    try {
      while (true) {
        const { retryAt } = pressure();
        // During recovery admit only one normal job until a real model call succeeds.
        const room = retryAt ? Date.now() >= retryAt && active === 0 : active < workers;
        if (!room && recovering) break;
        // Alternate first-PR priority with FIFO so retries and CI also get turns.
        const job = await queue.claimNext(candidate => isRecovery(candidate) ? !recovering : room,
          room && preferFirst ? isFirstPr : undefined);
        if (!job) break;
        const recovery = isRecovery(job);
        if (recovery) recovering = true;
        else {
          active++;
          preferFirst = !preferFirst;
        }
        void processJob(job)
          .catch(error => console.error(`[Review queue] write failed error=${error.name}`))
          .finally(() => {
            liveTimings.delete(job.id);
            if (recovery) recovering = false; else active--;
          });
      }
    } catch (error) {
      console.error(`[Review queue dispatcher] error=${error.name || 'Error'}`);
    } finally { busy = false; }
  }
  return { dispatch, runtime };
}
