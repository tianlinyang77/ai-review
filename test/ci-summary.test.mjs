import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeCiEvidence, upstreamStatusSignals, summarizeCiJob, summarizeCiWorkflow, boundedCiBody } from '../src/ci-summary.mjs';
import { analyzeCiJobs } from '../src/ci-analysis.mjs';

const base = { cause: "ModuleNotFoundError: No module named 'expecttest'", category: '依赖', relation: '相关',
  basis: '新增测试导入内部测试工具触发依赖缺失', suggestion: '安装明确的测试依赖或避免内部测试工具', verification: '验证收集后运行测试', limitations: '本批范围', kind: 'direct',
  evidence: ["L601: ModuleNotFoundError: No module named 'expecttest'"] };
const symptom = { ...base, cause: '请补充其它批次日志', kind: 'symptom', evidence: ['L505: Sending process closing signal SIGTERM'] };
const log = [symptom.evidence[0], base.evidence[0], 'L700: ERROR test_mega_moe_feature.py'].join('\n');
const finish = 'L60: [[ "${UNIT_RESULT}" == "success" ]]\nL67: UNIT_RESULT: failure\nL70: Process completed with exit code 1.';
const record = (results, complete = true) => ({ results, complete, upstreamSignals: [] });

test('CI citations must be verbatim and launcher summaries are not direct causes', () => {
  assert.equal(decodeCiEvidence(JSON.stringify(base), log).kind, 'direct');
  assert.throws(() => decodeCiEvidence(JSON.stringify({ ...base, kind: undefined }), log), /invalid_ci_evidence_schema/);
  for (const evidence of [['L999: ModuleNotFoundError: invented'], ['L510: ChildFailedError'], ['L700: ERROR test_mega_moe_feature.py'], ['L505: Sending process closing signal SIGTERM']]) {
    assert.throws(() => decodeCiEvidence(JSON.stringify({ ...base, evidence }), log + '\nL510: ChildFailedError'), /unverified_direct_evidence/);
  }
});

test('lint and compiler evidence do not require Python exception names', () => {
  for (const quote of ['L42: src/a.py:3:1: F401 os imported but unused', 'L99: undefined reference to run_test']) {
    assert.equal(decodeCiEvidence(JSON.stringify({ ...base, evidence: [quote] }), quote).kind, 'direct');
  }
});

test('middle-batch direct exception replaces contradictory per-batch requests in job conclusion', () => {
  const result = summarizeCiJob(record([symptom, base, { ...symptom, evidence: ['L700: ERROR test_mega_moe_feature.py'] }]));
  assert.equal(result.kind, 'direct'); assert.match(result.body, /expecttest/);
  assert.doesNotMatch(result.body, /请补充其它批次日志/);
  assert.equal(result.causes.length, 1);
});

test('duplicate direct evidence is combined but different exceptions and conflicts survive', () => {
  const duplicate = { ...base, relation: '无关' };
  const other = { ...base, cause: 'AssertionError: mismatch', evidence: ['L610: AssertionError: mismatch'] };
  const result = summarizeCiJob(record([base, duplicate, other]));
  assert.equal(result.causes.length, 2);
  assert.equal(result.causes[0].relation, '无法确定');
  assert.deepEqual(result.causes[0].sources, [1, 2]);
});

test('upstream status needs both failed value and explicit check/exit, never just Finish name', () => {
  assert.equal(upstreamStatusSignals(finish).length, 1);
  for (const text of ['UNIT_RESULT: failure', 'Process completed with exit code 1', 'Finish', finish.replace('==', '!=')]) {
    assert.equal(upstreamStatusSignals(text).length, 0);
  }
  const records = { 1: record([base]), 2: { ...record([symptom]), upstreamSignals: upstreamStatusSignals(finish) } };
  const summary = summarizeCiWorkflow([{ id: 1, name: 'Unit tests' }, { id: 2, name: 'Finish' }], records);
  assert.match(summary.body, /expecttest/); assert.doesNotMatch(summary.body, /Finish|连带失败信号/);
  assert.match(summary.body, /### 与本次改动的关系/); assert.match(summary.body, /### 建议处理/);
  assert.equal(summary.summaries[1].summary.kind, 'upstream');
  assert.match(summary.summaries[1].summary.body, /不指定其对应哪个上游 job/);
  assert.equal(summarizeCiJob({ ...record([base]), upstreamSignals: upstreamStatusSignals(finish) }).kind, 'direct');
});

test('partial analysis retains direct evidence without claiming all failures explained', () => {
  const summary = summarizeCiJob(record([base, null], false));
  assert.match(summary.body, /expecttest/); assert.match(summary.body, /不能认为所有失败均已解释/);
  assert.equal(summarizeCiJob(record([symptom])).kind, 'unknown');
});

test('bounded rendering drops complete details blocks, never leaves broken HTML', () => {
  const result = boundedCiBody('overview', ['### job\n\nsummary\n\n<details>\n' + 'x'.repeat(1000) + '\n</details>'], 250);
  assert.equal(result.displayClipped, true); assert(result.body.length <= 250);
  assert.doesNotMatch(result.body, /<details>/); assert.match(result.body, /summary/);
});

test('three-batch CI with downstream check is coherent, durable, and only unfinished units retry', async () => {
  let saved, calls = 0;
  const state = { read: async () => saved, write: async (_, v) => { saved = structuredClone(v); } };
  const options = { files: [], jobs: [{ id: 1, name: 'Unit tests', conclusion: 'failure' }, { id: 2, name: 'Finish', conclusion: 'failure' }],
    run: { id: 1, run_attempt: 1 }, pr: { head: { sha: 'head' }, base: { sha: 'base' } }, repository: 'synthetic/ci', state,
    readLog: async j => ({ chunks: j.id === 1 ? [symptom.evidence[0], base.evidence[0], 'L700: ERROR test_mega_moe_feature.py'] : [finish],
      available: true, bytes: 300, lines: 10, selectedLines: 10, matches: 2 }),
    modelClient: { generateReview: async ({ input }) => {
      calls++;
      return JSON.stringify(input.includes(base.evidence[0]) ? base : { ...symptom, evidence: [] });
    } } };
  const first = await analyzeCiJobs({ ...options, maxUnits: 2 });
  assert.equal(first.pending, 2); assert.match(first.body, /expecttest/);
  const next = await analyzeCiJobs(options);
  assert.equal(next.pending, 0); assert.equal(calls, 4);
  assert.match(next.body, /### 总结/); assert.doesNotMatch(next.body, /Finish|连带失败信号/);
  assert.doesNotMatch(next.body, /<details>|日志扫描|相关 diff|证据批次|请补充其它批次日志/);
  assert.equal(next.coverage, '');
  await analyzeCiJobs(options); assert.equal(calls, 4);
});

test('failed evidence extraction never erases prior direct evidence and remains resumable', async () => {
  let saved;
  const options = { files: [], jobs: [{ id: 1, name: 'unit' }], run: { id: 2 }, pr: { head: { sha: 'h' }, base: { sha: 'b' } }, repository: 's/c',
    state: { read: async () => saved, write: async (_, v) => { saved = structuredClone(v); } },
    readLog: async () => ({ chunks: [base.evidence[0], 'L700: tail'], available: true }),
    modelClient: { generateReview: async ({ input }) => { if (input.includes('L700: tail')) throw new Error('timeout'); return JSON.stringify(base); } } };
  const result = await analyzeCiJobs(options);
  assert.equal(result.pending, 1); assert.match(result.body, /expecttest/);
  assert.match(result.coverage, /分析未完成|续审/);
  assert.equal(saved.records[1].results[0].kind, 'direct'); assert.equal(saved.records[1].results[1], null);
});

test('public workflow summary combines duplicate task causes and omits internal evidence details', () => {
  const records = {
    1: record([base]),
    2: record([{ ...base, evidence: ['L601: ModuleNotFoundError: No module named \'expecttest\''] }]),
  };
  const summary = summarizeCiWorkflow([{ id: 1, name: 'Unit A' }, { id: 2, name: 'Unit B' }], records);
  assert.match(summary.body, /- Unit A、Unit B：ModuleNotFoundError/);
  assert.equal((summary.body.match(/ModuleNotFoundError/g) || []).length, 1);
  assert.doesNotMatch(summary.body, /证据批次|L601:|### 失败原因|验证方式|分析限制/);
});
