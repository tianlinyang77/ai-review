export function createActiveReviews() {
  const active = new Map();
  return {
    track(job, isCurrent) {
      if (job.kind === 'ci') return;
      const controller = new AbortController();
      active.set(job.id, { job, isCurrent, controller });
      return controller.signal;
    },
    untrack(job) { active.delete(job.id); },
    async refresh(repository, pullNumber, headSha) {
      await Promise.all([...active.values()].map(async review => {
        const { job, isCurrent, controller } = review;
        if (job.repository.toLowerCase() !== repository.toLowerCase() || job.pullNumber !== pullNumber ||
            job.headSha === headSha || controller.signal.aborted) return;
        // Webhooks can arrive out of order. Only GitHub can confirm that this snapshot is stale.
        if (!await isCurrent() && active.get(job.id) === review) {
          controller.abort(Object.assign(new Error('Snapshot changed'), { code: 'snapshot_changed' }));
        }
      }));
    },
  };
}
