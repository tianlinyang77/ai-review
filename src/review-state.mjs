import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const stateDirectory = () => process.env.AI_REVIEW_STATE_DIR || './review-state';

// Only hashes are used as filenames. State can contain review findings: keep it private.
export class ReviewState {
  constructor(directory = stateDirectory()) { this.directory = directory; }
  async read(key) {
    try { return JSON.parse(await fs.readFile(path.join(this.directory, `${digest(key)}.json`), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  async write(key, value) {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = path.join(this.directory, `${digest(key)}.json`);
    const temp = `${destination}.${randomUUID()}.tmp`;
    await fs.writeFile(temp, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(temp, destination);
  }
  async entries(indexDirectory = this.directory) {
    await fs.mkdir(indexDirectory, { recursive: true, mode: 0o700 });
    const values = [];
    for (const file of await fs.readdir(indexDirectory)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      try {
        values.push(JSON.parse(await fs.readFile(path.join(this.directory, file), 'utf8')));
      } catch (error) {
        // An enqueue in another process can expose its marker before its job.
        if (indexDirectory === this.directory || error.code !== 'ENOENT') throw error;
      }
    }
    return values;
  }
}

// One durable inbox, consumed by the service only. CLI publishing also goes here,
// so manual continuation cannot race the webhook worker or bypass its concurrency limit.
export class ReviewQueue {
  constructor(directory = stateDirectory()) {
    this.store = new ReviewState(path.join(directory, 'jobs'));
    this.pendingDirectory = path.join(directory, 'pending-jobs');
    this.claimChain = Promise.resolve();
  }
  async enqueue(job, { skipReason } = {}) {
    const id = randomUUID();
    const createdAt = Date.now();
    const record = { ...job, id, createdAt, timingTracked: true, queuedAt: createdAt };
    if (skipReason) await this.update(record, 'skipped', { reason: skipReason });
    else await this.writeQueued({ ...record, status: 'queued' });
    return id;
  }
  async get(id) { return this.store.read(id); }
  async update(job, status, result = {}) {
    const record = { ...job, status, updatedAt: Date.now(), ...result };
    if (job.startedAt && job.executionMs !== null) {
      record.executionMs = (job.executionMs ?? 0) + Math.max(0, record.updatedAt - job.startedAt);
    }
    delete record.startedAt;
    if (record.status === 'queued') return this.writeQueued({ ...record, queuedAt: record.updatedAt });
    await this.store.write(job.id, record);
    if (job.status === 'queued') await this.removeMarker(job.id);
  }
  marker(id) { return path.join(this.pendingDirectory, `${digest(id)}.json`); }
  async markPending(id) {
    await fs.mkdir(this.pendingDirectory, { recursive: true, mode: 0o700 });
    await fs.writeFile(this.marker(id), '', { mode: 0o600 });
  }
  async writeQueued(job) {
    // Record the marker first so a committed job is visible even if a CLI writer exits.
    await this.markPending(job.id);
    await this.store.write(job.id, job);
  }
  async removeMarker(id) {
    // The job state is authoritative. A leftover marker must not strand a claimed worker.
    try { await fs.rm(this.marker(id), { force: true }); }
    catch (error) { console.warn(`[Review queue] pending marker cleanup failed: ${error.code}`); }
  }
  async recover() {
    for (const job of await this.store.entries()) {
      // The interrupted interval has no reliable end time. Never bill downtime as work.
      if (job.status === 'running') await this.update({ ...job, executionMs: null }, 'queued');
      else if (job.status === 'queued') await this.markPending(job.id);
    }
  }
  async next(now = Date.now(), eligible = () => true, preferred) {
    const ready = (await this.store.entries(this.pendingDirectory))
      .filter(j => j.status === 'queued' && (!Number.isFinite(j.notBefore) || j.notBefore <= now) && eligible(j))
      .sort((a, b) => (a.yieldedAt ?? a.createdAt) - (b.yieldedAt ?? b.createdAt));
    return preferred ? ready.find(preferred) ?? ready[0] : ready[0];
  }
  // Serialize claims inside the single service process. Multiple queue workers
  // may process different jobs concurrently, but can never claim the same file.
  async claimNext(eligible, preferred) {
    let release;
    const previous = this.claimChain;
    this.claimChain = new Promise(resolve => { release = resolve; });
    await previous;
    try {
      const job = await this.next(Date.now(), eligible, preferred);
      if (!job) return undefined;
      const startedAt = Date.now();
      const claimed = { ...job, status: 'running', updatedAt: startedAt, startedAt };
      if (job.timingTracked) claimed.firstStartedAt ??= startedAt;
      delete claimed.notBefore;
      delete claimed.reason;
      await this.store.write(job.id, claimed);
      await this.removeMarker(job.id);
      return claimed;
    } finally {
      release();
    }
  }
}

export { limitModelConcurrency } from './model-concurrency.mjs';
