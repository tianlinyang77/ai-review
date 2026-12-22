import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { RequestError } from 'octokit';
import { reviewPrBatches } from '../src/pr-review.mjs';
import { ReviewState } from '../src/review-state.mjs';

import {
  buildPrReviewPublication,
  deleteProgressComment,
  finalizePrReview,
  progressMarker,
  publishPrReview,
  renderCiBackfeed,
  rightSideLines,
  updateReviewWithCiEvidence,
  upsertProgressComment,
} from '../src/pr-publication.mjs';

const pr = { number: 7, title: 'fix empty input', head: { sha: 'head123' }, base: { sha: 'base123' } };
const files = [{ filename: 'src/a.py', status: 'modified', additions: 2, deletions: 1,
  patch: '@@ -10,3 +10,4 @@\n context\n-old\n+new\n+extra\n tail' }];
const finding = { priority: 'P2', title: '空输入会异常', file: 'src/a.py', line: 12,
  trigger: '输入为空时', evidence: '新增分支直接访问首元素。', impact: '请求会抛出异常。', suggestion: '访问前先判空。' };
const result = overrides => ({ reviewFindings: [], candidateCount: 0, verificationFiltered: 0, partial: false,
  reviewedFiles: 1, partialFiles: 0, pendingFiles: 0, totalFiles: 1, failureSummary: [], ...overrides });

test('unified diff exposes only context and added RIGHT-side lines', () => {
  assert.deepEqual([...rightSideLines(files[0].patch)], [10, 11, 12, 13]);
  assert.equal(rightSideLines('@@ -1,2 +1 @@\n-deleted\n context').has(1), true);
  assert.equal(rightSideLines('@@ -1 +0,0 @@\n-deleted').size, 0);
});

test('review body uses the four agreed statuses and collapsed summaries', () => {
  const cases = [
    [result({ reviewFindings: [{ ...finding, priority: 'P1' }], candidateCount: 1 }), /🔴 需要修改/],
    [result({ reviewFindings: [finding], candidateCount: 1 }), /🟡 建议修改/],
    [result({}), /🟢 未发现有明确证据的问题/],
    [result({ partial: true, pendingFiles: 1, reviewedFiles: 0 }), /⚪ 审查未完成/],
  ];
  for (const [reviewResult, expected] of cases) {
    const publication = buildPrReviewPublication({ pr, files, result: reviewResult });
    assert.match(publication.body, expected);
    assert.match(publication.body, /<summary>变更概览<\/summary>/);
    assert.match(publication.body, /<summary>文件审查摘要<\/summary>/);
    assert.match(publication.body, /<summary>审查信息<\/summary>/);
    assert.doesNotMatch(publication.body, /reviewctl|votes/i);
  }
  assert.match(buildPrReviewPublication({ pr, files, result: cases[0][0] }).body, /提交修复并推送新 commit 后/);
  assert.match(buildPrReviewPublication({ pr, files, result: cases[1][0] }).body, /提交修复并推送新 commit 后/);
  assert.doesNotMatch(buildPrReviewPublication({ pr, files, result: cases[2][0] }).body, /提交修复并推送新 commit 后/);
  assert.doesNotMatch(buildPrReviewPublication({ pr, files, result: cases[3][0] }).body, /提交修复并推送新 commit 后/);
});

test('change overview shows semantic items and moves raw counts to review information', () => {
  const publication = buildPrReviewPublication({ pr, files, result: result({ changeOverview: ['增加空输入保护', '补充异常路径测试'] }) });
  const overview = publication.body.match(/<summary>变更概览<\/summary>([\s\S]*?)<\/details>/)[1];
  assert.match(overview, /本次变更主要包含/);
  assert.match(overview, /增加空输入保护/);
  assert.match(overview, /补充异常路径测试/);
  assert.doesNotMatch(overview, /PR：|变更文件：|代码变更：|fix empty input|\+2\/-1/);
  assert.match(publication.body, /变更统计：1 个文件，\+2\/-1/);
});

test('missing overview uses an honest fallback and sensitive overview is never published', () => {
  const fallback = buildPrReviewPublication({ pr, files, result: result({}) });
  assert.match(fallback.body, /语义概览暂未生成/);
  const protectedResult = buildPrReviewPublication({ pr, files, result: result({ changeOverview: ['联系 person@example.com 处理'] }) });
  assert.doesNotMatch(protectedResult.body, /person@example\.com/);
  assert.match(protectedResult.body, /🟢 未发现有明确证据的问题/);
  assert.match(protectedResult.body, /发布前敏感信息保护：1 项/);
});

test('valid findings become native inline comments and severity counts', () => {
  const publication = buildPrReviewPublication({ pr, files, result: result({ reviewFindings: [finding], candidateCount: 3, verificationFiltered: 2 }) });
  assert.deepEqual(publication.comments.map(({ path, line, side }) => ({ path, line, side })),
    [{ path: 'src/a.py', line: 12, side: 'RIGHT' }]);
  assert.match(publication.comments[0].body, /P2 · 空输入会异常/);
  assert.match(publication.body, /P2 × 1/);
  assert.match(publication.body, /候选问题：3 项；证据复核过滤：2 项/);
});

test('invalid, deleted or missing coordinates stay in the review body', () => {
  const publication = buildPrReviewPublication({ pr, files, result: result({ reviewFindings: [{ ...finding, line: 99 }], candidateCount: 1 }) });
  assert.equal(publication.comments.length, 0);
  assert.match(publication.body, /无法定位到 diff 行的问题（1）/);
  assert.match(publication.body, /空输入会异常/);
});

test('sensitive findings are never echoed and make the public conclusion incomplete', () => {
  const secret = 'person@example.com';
  const publication = buildPrReviewPublication({ pr, files, result: result({ reviewFindings: [{ ...finding, evidence: secret }], candidateCount: 1 }) });
  assert.equal(publication.comments.length, 0);
  assert.doesNotMatch(publication.body, /person@example\.com/);
  assert.match(publication.body, /⚪ 审查未完成/);
  assert.match(publication.body, /发布前敏感信息保护：1 项/);
});

test('large PR file table is bounded and summarizes the rest', () => {
  const many = Array.from({ length: 35 }, (_, index) => ({ filename: `src/f${index}.py`, status: 'modified', additions: index, deletions: 0, patch: '@@ -1 +1 @@\n-old\n+new' }));
  const publication = buildPrReviewPublication({ pr, files: many, result: result({ totalFiles: 35, reviewedFiles: 35 }) });
  assert.equal((publication.body.match(/^\| <code>src\/f\d+\.py<\/code> \|/gm) || []).length, 20);
  assert.match(publication.body, /其余 15 个文件未逐项展开/);
});

test('very long unpositioned findings remain within GitHub review body limits', () => {
  const long = '\\`*_[]()#!|'.repeat(100);
  const findings = Array.from({ length: 12 }, (_, index) => ({ ...finding, line: null, title: `问题 ${index}`,
    trigger: long, evidence: long, impact: long, suggestion: long }));
  const publication = buildPrReviewPublication({ pr, files, result: result({ reviewFindings: findings, candidateCount: findings.length }) });
  assert.ok(Buffer.byteLength(publication.body, 'utf8') < 65536);
  assert.match(publication.body, /其余 7 项未在总评中展开/);
});

function octokitFixture({ reviews = [], comments = [], current = true } = {}) {
  const calls = { createReview: [], updateReview: [], createComment: [], updateComment: [], deleteComment: [] };
  const octokit = {
    paginate: async method => method === octokit.rest.pulls.listReviews ? reviews : comments,
    rest: {
      pulls: {
        listReviews: Symbol('listReviews'),
        createReview: async options => { calls.createReview.push(options); return { data: { id: 88 } }; },
        updateReview: async options => { calls.updateReview.push(options); return { data: { id: options.review_id } }; },
      },
      issues: {
        listComments: Symbol('listComments'),
        createComment: async options => { calls.createComment.push(options); return { data: { id: 77 } }; },
        updateComment: async options => { calls.updateComment.push(options); return { data: {} }; },
        deleteComment: async options => { calls.deleteComment.push(options); return { data: {} }; },
      },
    },
  };
  return { octokit, calls, isCurrent: async () => current };
}

test('timed-out PR waits before publishing and resumes only the missing batch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-resume-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fixture = octokitFixture();
  const job = { repository: 'o/r', pullNumber: 7, headSha: pr.head.sha };
  const input = ['a.py', 'b.py'].map(filename => ({ filename, status: 'added', patch: '+value = 1\n'.repeat(600) }));
  const attempts = [];
  let available = false;
  const client = { async generateReview({ input, timeoutMs }) {
    const name = input.match(/FILE: (\w+.py)/)[1];
    attempts.push([name, timeoutMs]);
    if (name === 'b.py' && !available) throw new DOMException('deadline', 'TimeoutError');
    return '{"findings":[]}';
  } };
  const run = async job => {
    const report = await reviewPrBatches({ ...job, files: input, client, initialTimeoutMs: 240000, state: new ReviewState(dir), log() {} });
    return finalizePrReview({ ...fixture, job, owner: 'o', repo: 'r', currentPr: pr, files: input, result: report });
  };
  const waiting = await run(job);
  assert.equal(waiting.reason, 'model_timeout_scheduled');
  assert.equal(waiting.notBefore, 1_300_000);
  assert.equal(waiting.summary.completed, 1);
  assert.equal(fixture.calls.createReview.length, 0);
  t.mock.timers.tick(300000);
  available = true;
  const finished = await run({ ...job, timeoutRetries: waiting.timeoutRetries });
  assert.equal(finished.status, 'done');
  assert.equal(finished.summary.completed, 2);
  assert.deepEqual(attempts, [['a.py', 240000], ['b.py', 240000], ['b.py', 300000], ['b.py', 300000]]);
  assert.equal(fixture.calls.createReview.length, 1);
});

test('after publication, a 503 listing progress comments cannot restart the PR', async () => {
  const fixture = octokitFixture();
  const options = { ...fixture, owner: 'o', repo: 'r', files, currentPr: pr,
    job: { repository: 'o/r', pullNumber: 7, timeoutRetries: 1 },
    result: result({ failures: 1, timeoutFailures: 1, partial: true }) };
  fixture.octokit.paginate = async method => {
    if (method === fixture.octokit.rest.pulls.listReviews) return [];
    throw new RequestError('private', 503, { request: { headers: {}, method: 'GET', url: '/private' } });
  };
  const outcome = await finalizePrReview(options);
  assert.equal(fixture.calls.createReview.length, 1);
  assert.equal(outcome.reason, 'review_followup_failed');
  assert.equal(outcome.status, 'paused');
  assert.equal(outcome.githubFailure.status, 503);
  assert.equal(outcome.notBefore, undefined);
});

test('a final PR timeout yields one honest partial review, never another automatic retry', async () => {
  const fixture = octokitFixture();
  const outcome = await finalizePrReview({ ...fixture, owner: 'o', repo: 'r', files, currentPr: pr,
    job: { repository: 'o/r', pullNumber: 7, timeoutRetries: 1 },
    result: result({ failures: 1, timeoutFailures: 1, partial: true }) });
  assert.equal(outcome.status, 'paused');
  assert.equal(outcome.reason, 'model_timeout_exhausted');
  assert.equal(fixture.calls.createReview.length, 1);
  assert.match(fixture.calls.createReview[0].body, /审查未完成/);
});

test('publisher always creates COMMENT review with commit and inline coordinates', async () => {
  const fixture = octokitFixture();
  const published = await publishPrReview({ octokit: fixture.octokit, owner: 'o', repo: 'r', pullNumber: 7, pr, files,
    result: result({ reviewFindings: [finding], candidateCount: 1 }), botLogin: 'reviewer[bot]', isCurrent: fixture.isCurrent });
  assert.equal(published.created, true);
  assert.equal(fixture.calls.createReview.length, 1);
  const call = fixture.calls.createReview[0];
  assert.equal(call.event, 'COMMENT');
  assert.equal(call.commit_id, 'head123');
  assert.deepEqual(call.comments.map(({ path, line, side }) => ({ path, line, side })), [{ path: 'src/a.py', line: 12, side: 'RIGHT' }]);
  assert.notEqual(call.event, 'REQUEST_CHANGES');
  assert.notEqual(call.event, 'APPROVE');
});

test('stale snapshots and duplicate results never create another review', async () => {
  const stale = octokitFixture({ current: false });
  const staleResult = await publishPrReview({ octokit: stale.octokit, owner: 'o', repo: 'r', pullNumber: 7, pr, files,
    result: result({}), botLogin: 'reviewer[bot]', isCurrent: stale.isCurrent });
  assert.equal(staleResult.stale, true);
  assert.equal(stale.calls.createReview.length, 0);

  const initial = buildPrReviewPublication({ pr, files, result: result({}) });
  const duplicate = octokitFixture({ reviews: [{ user: { login: 'reviewer[bot]' }, body: initial.body }] });
  const duplicateResult = await publishPrReview({ octokit: duplicate.octokit, owner: 'o', repo: 'r', pullNumber: 7, pr, files,
    result: result({}), botLogin: 'reviewer[bot]' });
  assert.equal(duplicateResult.duplicate, true);
  assert.equal(duplicate.calls.createReview.length, 0);
});

test('progress comments update and delete only the same head marker', async () => {
  const marker = progressMarker(7, 'head123');
  const fixture = octokitFixture({ comments: [
    { id: 1, user: { login: 'reviewer[bot]' }, body: `${marker}\nold` },
    { id: 2, user: { login: 'reviewer[bot]' }, body: `${progressMarker(7, 'older')}\nhistory` },
    { id: 3, user: { login: 'someone' }, body: marker },
    { id: 4, user: { login: 'reviewer[bot]' }, body: '<!-- github-ai-reviewer:7 -->\nlegacy' },
  ] });
  await upsertProgressComment({ octokit: fixture.octokit, owner: 'o', repo: 'r', pullNumber: 7, headSha: 'head123', body: 'new', botLogin: 'reviewer[bot]' });
  assert.deepEqual(fixture.calls.updateComment.map(call => call.comment_id), [1]);
  assert.equal(fixture.calls.createComment.length, 0);
  const deleted = await deleteProgressComment({ octokit: fixture.octokit, owner: 'o', repo: 'r', pullNumber: 7, headSha: 'head123', botLogin: 'reviewer[bot]' });
  assert.equal(deleted, 1);
  assert.deepEqual(fixture.calls.deleteComment.map(call => call.comment_id), [1]);
});

test('CI evidence updates the existing COMMENTED review instead of creating a separate conclusion', async () => {
  const initial = buildPrReviewPublication({ pr, files, result: result({}) });
  const reviews = [{ id: 55, user: { login: 'reviewer[bot]' }, body: initial.body }];
  const fixture = octokitFixture({ reviews });
  const run = { id: 123, run_attempt: 1, name: 'Unit tests' };
  const ciResult = { pending: 0, ciEvidence: [{ job: 'unit', cause: '断言失败', category: '代码', relation: '相关',
    basis: '失败测试覆盖本次修改路径', suggestion: '修复返回值后执行该测试' }] };
  const updated = await updateReviewWithCiEvidence({ octokit: fixture.octokit, owner: 'o', repo: 'r', pullNumber: 7,
    headSha: 'head123', botLogin: 'reviewer[bot]', run, result: ciResult, isCurrent: fixture.isCurrent });
  assert.equal(updated.integrated, true);
  assert.equal(fixture.calls.updateReview.length, 1);
  assert.match(fixture.calls.updateReview[0].body, /🔴 需要修改/);
  assert.match(fixture.calls.updateReview[0].body, /CI 失败证据：Unit tests/);
  assert.match(fixture.calls.updateReview[0].body, /断言失败/);
  assert.equal(fixture.calls.createComment.length, 0);
});

test('restricted CI backfeed never includes model fields or sensitive workflow names', () => {
  const secret = 'person@example.com';
  const body = renderCiBackfeed({ run: { id: 5, run_attempt: 1, name: `Quality Gate ${secret}` }, restricted: true,
    result: { ciEvidence: [{ job: secret, cause: secret, category: '代码', relation: '相关', basis: secret, suggestion: secret }] } });
  assert.doesNotMatch(body, /person@example\.com/);
  assert.match(body, /敏感命中原文/);
});

test('freshly created review can receive CI backfeed without waiting for list consistency', async () => {
  const fixture = octokitFixture({ reviews: [] });
  const updated = await updateReviewWithCiEvidence({ octokit: fixture.octokit, owner: 'o', repo: 'r', pullNumber: 7,
    headSha: 'head123', botLogin: 'reviewer[bot]', reviewId: 88,
    reviewBody: '<!-- github-ai-review:v1:7:head123:fresh -->\n## AI Review\n\n### 🟢 未发现有明确证据的问题\n\n已完成代码审查。',
    run: { id: 9, run_attempt: 1, name: 'Unit tests' },
    result: { pending: 0, ciEvidence: [{ job: 'unit', cause: '断言失败', category: '代码', relation: '相关',
      basis: '失败用例覆盖改动', suggestion: '修复后重跑用例' }] } });
  assert.equal(updated.integrated, true);
  assert.equal(fixture.calls.updateReview[0].review_id, 88);
  assert.match(fixture.calls.updateReview[0].body, /CI 失败证据/);
});
