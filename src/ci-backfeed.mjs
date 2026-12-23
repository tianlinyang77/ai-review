const locks = new Map();

const scopeKey = ({ repository, pullNumber, headSha }) =>
  `${String(repository).toLowerCase()}/${pullNumber}/${headSha}`;

export const ciBackfeedRecordKey = ({ repository, pullNumber, headSha, run }) =>
  `ci-backfeed/v1/${scopeKey({ repository, pullNumber, headSha })}/${run.id}/${run.run_attempt || 1}`;

function successKey(record) {
  const { workflow_id, run_number } = record.run;
  if (!Number.isSafeInteger(workflow_id) || !Number.isSafeInteger(run_number)) return null;
  return `ci-success/v1/${scopeKey(record)}/${workflow_id}`;
}

// A successful run can finish before an older failure has saved its analysis.
// Serialize with publication so an already-applied failure is visible to recovery.
export async function rememberCiSuccess(state, record) {
  const key = successKey(record);
  if (!state || !key) return;
  await withScopeLock(scopeKey(record), async () => {
    const latest = await state.read(key);
    if (!latest || latest.runNumber < record.run.run_number) {
      await state.write(key, { runNumber: record.run.run_number });
    }
  });
}

export async function supersededByCiSuccess(state, record) {
  const key = successKey(record);
  if (!state || !key || record.run.conclusion === 'success') return false;
  const latest = await state.read(key);
  return latest?.runNumber > record.run.run_number;
}

export async function ciBackfeedIsCurrent({ octokit, owner, repo, headSha, run }) {
  const { data: latest } = await octokit.rest.actions.getWorkflowRun({ owner, repo, run_id: run.id });
  return latest.status === 'completed' && latest.head_sha === headSha &&
    latest.run_attempt === (run.run_attempt || 1) &&
    (run.conclusion ? latest.conclusion === run.conclusion : latest.conclusion !== 'success');
}

async function withScopeLock(scope, action) {
  const previous = locks.get(scope) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  locks.set(scope, current);
  await previous;
  try { return await action(); }
  finally {
    release();
    if (locks.get(scope) === current) locks.delete(scope);
  }
}

export async function savePendingCiBackfeed(state, record) {
  if (!state) return { ...record, status: 'pending', key: ciBackfeedRecordKey(record) };
  const key = ciBackfeedRecordKey(record);
  const previous = await state.read(key);
  if (previous?.status === 'applied') return previous;
  const saved = {
    ...record,
    key,
    version: 1,
    status: 'pending',
    createdAt: previous?.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
  await state.write(key, saved);
  return saved;
}

export async function applyPendingCiBackfeeds({ state, successState, repository, pullNumber, headSha, apply }) {
  if (!state?.entries || typeof apply !== 'function') return { applied: 0, deferred: 0 };
  const scope = scopeKey({ repository, pullNumber, headSha });
  return withScopeLock(scope, async () => {
    const scoped = (await state.entries()).filter(record => record?.run && scopeKey(record) === scope);
    const pending = scoped.filter(record => record.status === 'pending')
      .sort((a, b) => a.createdAt - b.createdAt || a.run.id - b.run.id);
    let applied = 0, deferred = 0;
    for (const snapshot of pending) {
      const record = await state.read(snapshot.key);
      if (record?.status !== 'pending') continue;
      if (await supersededByCiSuccess(successState, record) || scoped.some(other => (other.run.id === record.run.id &&
        (other.run.run_attempt || 1) > (record.run.run_attempt || 1)) ||
        (other.run.conclusion === 'success' && other.run.supersededRunIds?.includes(record.run.id)))) {
        await state.write(record.key, { ...record, status: 'superseded', updatedAt: Date.now() });
        continue;
      }
      const outcome = await apply(record);
      if (!outcome?.integrated) { deferred++; continue; }
      await state.write(record.key, { ...record, status: 'applied', appliedAt: Date.now(), updatedAt: Date.now(),
        reviewId: outcome.reviewId || null });
      applied++;
    }
    return { applied, deferred };
  });
}
