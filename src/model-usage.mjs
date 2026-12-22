import { AsyncLocalStorage } from 'node:async_hooks';

const usageContext = new AsyncLocalStorage();

export function currentModelTask() {
  return usageContext.getStore()?.task;
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function addCount(left, right) {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
}

function normalizedUsage(value = {}) {
  return {
    requests: tokenCount(value.requests),
    inputTokens: tokenCount(value.inputTokens),
    outputTokens: tokenCount(value.outputTokens),
    reasoningTokens: tokenCount(value.reasoningTokens),
    totalTokens: tokenCount(value.totalTokens),
  };
}

function recordUsage(target, metadata = {}) {
  const inputTokens = tokenCount(metadata.inputTokens);
  const outputTokens = tokenCount(metadata.outputTokens);
  const reportedTotal = tokenCount(metadata.totalTokens);
  target.requests = addCount(target.requests, 1);
  target.inputTokens = addCount(target.inputTokens, inputTokens);
  target.outputTokens = addCount(target.outputTokens, outputTokens);
  target.reasoningTokens = addCount(target.reasoningTokens, tokenCount(metadata.reasoningTokens));
  target.totalTokens = addCount(target.totalTokens, reportedTotal || addCount(inputTokens, outputTokens));
}

export function createModelUsageMeter(client) {
  const meteredClient = {
    ...client,
    async generateReview(options = {}) {
      const current = usageContext.getStore();
      const originalMetadata = options.onMetadata;
      return client.generateReview({
        ...options,
        onMetadata(metadata) {
          if (current) recordUsage(current.usage, metadata);
          originalMetadata?.(metadata);
        },
        onTransport(measurement) {
          if (current) {
            const { timing } = current;
            timing.modelWaitMs = addCount(timing.modelWaitMs, measurement.waitMs);
            timing.modelRequests = addCount(timing.modelRequests, 1);
            if (measurement.timedOut) timing.modelTimeouts = addCount(timing.modelTimeouts, 1);
          }
          options.onTransport?.(measurement);
        },
      });
    },
  };

  return {
    client: meteredClient,
    createScope(previousUsage, previousTiming) {
      const usage = normalizedUsage(previousUsage);
      const timing = {
        modelWaitMs: tokenCount(previousTiming?.modelWaitMs),
        modelRequests: tokenCount(previousTiming?.modelRequests),
        modelTimeouts: tokenCount(previousTiming?.modelTimeouts),
      };
      const context = { usage, timing, task: Symbol() };
      return {
        run(task) { return usageContext.run(context, task); },
        snapshot() { return { ...usage }; },
        timing() { return { ...timing }; },
      };
    },
  };
}

export function hasReportedUsage(usage) {
  return tokenCount(usage?.requests) > 0;
}
