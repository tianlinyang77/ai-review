import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReviewQueue, digest } from '../src/review-state.mjs';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'review-queue-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, queue: new ReviewQueue(directory) };
}

test('startup indexes legacy queued and interrupted jobs and preserves finished history', async t => {
  const { queue } = await fixture(t);
  for (const [id, status, createdAt] of [['a', 'running', 1], ['b', 'queued', 2], ['c', 'paused', 3], ['d', 'done', 4]]) {
    await queue.store.write(id, { id, status, createdAt });
  }
  await queue.recover();
  assert.equal((await queue.claimNext()).id, 'a');
  assert.equal((await queue.claimNext()).id, 'b');
  assert.equal(await queue.claimNext(), undefined);
  assert.equal((await queue.store.entries()).length, 4);
  assert.equal((await queue.get('c')).status, 'paused');
  assert.equal((await queue.get('d')).status, 'done');
});

test('a separate CLI producer is visible to live workers; claims do not read finished history', async t => {
  const { directory, queue } = await fixture(t);
  await queue.recover();
  const moduleUrl = new URL('../src/review-state.mjs', import.meta.url).href;
  const id = execFileSync(process.execPath, ['--input-type=module', '-e',
    'const { ReviewQueue } = await import(process.argv[1]); console.log(await new ReviewQueue(process.argv[2]).enqueue({kind:"ci"}));',
    moduleUrl, directory], { encoding: 'utf8' }).trim();
  await fs.writeFile(path.join(directory, 'jobs', digest('unrelated-history') + '.json'), 'invalid history sentinel');
  const claims = (await Promise.all(Array.from({ length: 5 }, () => queue.claimNext()))).filter(Boolean);
  assert.deepEqual(claims.map(job => job.id), [id]);
  await queue.update(claims[0], 'done');
  assert.equal((await queue.get(id)).status, 'done');
  assert.equal(await queue.claimNext(), undefined);
  assert.deepEqual(await fs.readdir(queue.pendingDirectory), []);
});

test('a delayed retry keeps its place by creation time once eligible', async t => {
  const { queue } = await fixture(t);
  const id = await queue.enqueue({ kind: 'pr' });
  const first = await queue.claimNext();
  const later = Date.now() + 60000;
  await queue.update(first, 'queued', { notBefore: later });
  const other = await queue.enqueue({ kind: 'ci' });
  assert.equal((await queue.claimNext()).id, other);
  assert.equal(await queue.next(later - 1), undefined);
  assert.equal((await queue.next(later)).id, id);
});

test('markers without a committed queued record do not block other jobs', async t => {
  const { directory, queue } = await fixture(t);
  await queue.store.write('old', { id: 'old', status: 'done', createdAt: 1 });
  const nextId = await queue.enqueue({ kind: 'ci' });
  for (const id of ['not-written-yet', 'old']) {
    await fs.writeFile(path.join(directory, 'pending-jobs', digest(id) + '.json'), '');
  }
  assert.equal((await queue.claimNext()).id, nextId);
  assert.equal(await queue.claimNext(), undefined);
});
