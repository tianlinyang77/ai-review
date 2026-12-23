import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReviewState } from '../src/review-state.mjs';
import {generateCiEvidence,analyzeCiJobs} from '../src/ci-analysis.mjs';
import {upstreamStatusSignals,summarizeCiJob,resolveCiQuote,decodeCiEvidence} from '../src/ci-summary.mjs';
import {createModelClient} from '../src/model-client.mjs';
import {extractEvidence,jobLog} from '../src/ci-evidence.mjs';
import {githubRetryDecision} from '../src/retry-policy.mjs';
import {reviewErrorCode} from '../src/review-errors.mjs';
const evidenceLog='L1: AssertionError: 0.5390625 not greater than or equal to 0.64';
const result={cause:'精度低于阈值',category:'代码',relation:'无法确定',basis:'只有测试结果',suggestion:'排查精度',verification:'验证同一测试',limitations:'未运行代码',kind:'direct',evidence:[evidenceLog]};
const options={input:evidenceLog,evidenceLog};
test('timestamp-omitted quotes resolve to exact original evidence without changing message content',()=>{
  const original='L6920: 2026-09-13T16:15:27.9647700Z AssertionError: 0.55078125 not greater than or equal to 0.64';
  const quote='L6920: AssertionError: 0.55078125 not greater than or equal to 0.64';
  assert.equal(resolveCiQuote(quote,original),original);
  assert.deepEqual(decodeCiEvidence(JSON.stringify({...result,evidence:[quote]}),original).evidence,[original]);
  for(const bad of [quote.replace('0.55078125','0.9'),quote.replace('L6920','L6921'),quote+'...',quote.replace('AssertionError','RuntimeError')]) assert.equal(resolveCiQuote(bad,original),null);
  assert.equal(resolveCiQuote(quote,original+'\n'+original),null);
  assert.equal(resolveCiQuote('L1: contact user@example.test','L1: 2026-09-13T16:15:27.9647700Z contact user@example.test'),null);
});
test('CI retries protocol exceptions with larger output and safe metadata',async()=>{
  const tokens=[], logs=[];
  const actual=await generateCiEvidence({generateReview:async opts=>{
    tokens.push(opts.maxOutputTokens); assert.equal(opts.disableThinking,true);
    opts.onMetadata({stopReason:tokens.length===1?'length':'stop',outputTokens:6000,reasoningTokens:5999,secret:'do-not-log'});
    if(tokens.length===1) throw Object.assign(new Error('private-provider-body'),{code:'incomplete_response',reason:'output_truncated'});
    return JSON.stringify(result);
  }},{...options,log:l=>logs.push(l)});
  assert.equal(actual.kind,'direct'); assert.deepEqual(tokens,[6000,12000]);
  assert.match(logs.join(''),/output_truncated/);assert.doesNotMatch(logs.join(''),/private-provider-body|do-not-log/);
});
test('CI delegates timeouts to the unit retry policy while schema retries remain finite',async()=>{
  for(const [output,expected] of [[()=>{throw Object.assign(new Error('private'),{name:'TimeoutError'});},'timeout'],[()=>'{','ci_schema_invalid'],[()=>JSON.stringify({...result,evidence:['L99: invented']}),'ci_evidence_invalid']]){
    let calls=0;
    await assert.rejects(generateCiEvidence({generateReview:async()=>{calls++;return output();}},options),e=>reviewErrorCode(e)===expected);
    assert.equal(calls,expected==='timeout'?1:2);
  }
});
test('CI sends stage and freshness to the model scheduler and never format-retries HTTP errors', async () => {
  const isCurrent = async () => true;
  for (const status of [400, 401, 403, 404, 413, 422, 429, 502, 503]) {
    const error = Object.assign(new Error('private'), { status });
    const calls = [];
    const client = { async generateReview(opts) { calls.push(opts); throw error; } };
    await assert.rejects(generateCiEvidence(client, { ...options, isCurrent }), err => err === error);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].stage, 'ci');
    assert.equal(calls[0].isCurrent, isCurrent);
  }
});

const longChunk = 'L1: ' + 'a'.repeat(1500) + '\nL2: ' + 'b'.repeat(1500) + '\n';
const unknown = JSON.stringify({ ...result, kind: 'unknown', evidence: [] });
function evidenceRun(generateReview) {
  return {
    files: [], jobs: [{ id: 1, name: 'test', conclusion: 'failure' }], run: { id: 5, run_attempt: 1 },
    repository: 'synthetic/ci', pr: { head: { sha: 'h' }, base: { sha: 'b' } },
    modelClient: { generateReview }, readLog: async () => ({ chunks: [longChunk], available: true }),
    log: () => {},
  };
}

test('temporary CI log errors preserve checkpoints and forward only safe retry information', async t => {
  const redirect = () => new Response(null, { status: 302, headers: { location: 'https://test.invalid/log?sig=private-url' } });
  const replies = [
    () => new Response('private-body', { status: 429, headers: { 'retry-after': '90', 'set-cookie': 'private-header' } }),
    redirect, () => new Response('private-body', { status: 503 }),
    redirect, () => { throw new DOMException('private-timeout', 'TimeoutError'); },
    redirect, () => new Response(new ReadableStream({ start(c) { c.error(new Error('private-stream')); } })),
  ];
  t.mock.method(globalThis, 'fetch', async () => replies.shift()());
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ci-log-resume-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls = [];
  const args = evidenceRun(async ({ input }) => { calls.push(input); return unknown; });
  args.state = new ReviewState(directory);
  const log = async () => ({ chunks: [longChunk, evidenceLog], available: true });
  await analyzeCiJobs({ ...args, readLog: log, maxUnits: 1 });
  const saved = await args.state.entries();
  const api = { auth: async () => ({ token: 'private-auth' }) };
  for (const status of [429, 503, 0, 0]) {
    await assert.rejects(analyzeCiJobs({ ...args, readLog: () => jobLog(api, 'org', 'repo', 1) }), error => {
      const decision = githubRetryDecision({}, error, 1000);
      assert.equal(decision.reason, 'github_retry_scheduled');
      assert.equal(decision.githubFailure.status, status);
      if (status === 429) assert.equal(decision.notBefore, 91000);
      assert.doesNotMatch(JSON.stringify(error) + error.message, /private-|test\.invalid/);
      return true;
    });
    assert.deepEqual(await args.state.entries(), saved);
  }
  assert.equal(calls.length, 1);
  assert.equal((await analyzeCiJobs({ ...args, readLog: log })).complete, 1);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes(evidenceLog));
});

test('a denied CI log read stops before inference and preserves the GitHub permission diagnosis', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('private-403', { status: 403 }));
  let calls = 0;
  const args = evidenceRun(async () => { calls++; return unknown; });
  args.readLog = () => jobLog({ auth: async () => ({ token: 'private-auth' }) }, 'org', 'repo', 1);
  await assert.rejects(analyzeCiJobs(args), error => {
    const decision = githubRetryDecision({}, error);
    assert.equal(decision.reason, 'github_request_failed');
    assert.equal(decision.githubFailure.category, 'forbidden');
    assert.doesNotMatch(JSON.stringify(decision), /private-/);
    return true;
  });
  assert.equal(calls, 0);
});

test('expired CI logs retain the unavailable-log fallback without scheduling a retry', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('private-404', { status: 404 }));
  const args = evidenceRun(async () => unknown);
  args.readLog = () => jobLog({ auth: async () => ({ token: 'private-auth' }) }, 'org', 'repo', 1);
  const result = await analyzeCiJobs(args);
  assert.equal(result.pending, 1);
  assert.match(result.coverage, /日志不完整或不可用/);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
});

test('even a splittable CI unit gets only one longer timeout on identical input', async () => {
  for (const succeeds of [true, false]) {
    const calls = [];
    const args = evidenceRun(async opts => {
      calls.push(opts);
      if (succeeds && calls.length === 2) return unknown;
      throw Object.assign(new Error('private'), { name: 'TimeoutError' });
    });
    const report = await analyzeCiJobs(args);
    assert.deepEqual(calls.map(c => c.timeoutMs), [undefined, 300000]);
    assert.equal(calls[0].input, calls[1].input);
    assert.equal(report.pending, succeeds ? 0 : 1);
  }
});

test('CI splits oversized input and resumes from the failed child after a provider outage', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ci-resume-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const failure = Object.assign(new Error('private-provider-body'), { status: 429 });
  const calls = [];
  const args = evidenceRun(async ({ input }) => {
    calls.push(input);
    if (calls.length === 1) throw Object.assign(new Error('too large'), { status: 413 });
    if (calls.length === 3) throw failure;
    return unknown;
  });
  args.state = new ReviewState(directory);
  args.jobs.push({ id: 2, name: 'test-2', conclusion: 'failure' });
  await assert.rejects(analyzeCiJobs(args), err => err === failure);
  assert.equal(calls.length, 3);
  const [snapshot] = await args.state.entries();
  assert.equal(snapshot.records[1].results[0].children[0].kind, 'unknown');
  assert.equal(snapshot.records[1].results[0].children[1], null);
  assert.equal(snapshot.records[1].failures['1.2'], 'rate_limit');
  assert.equal(snapshot.records[2], undefined);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-provider-body/);
  args.state = new ReviewState(directory);
  const report = await analyzeCiJobs(args);
  assert.equal(report.complete, 2);
  assert.equal(calls.length, 5);
  assert.equal(calls[2], calls[3]);
  assert.deepEqual((await args.state.entries())[0].records[1].failures, {});
});

test('errors during the extended CI attempt propagate before the next unit', async () => {
  for (const error of [Object.assign(new Error(), { status: 503 }), Object.assign(new Error(), { code: 'snapshot_unavailable' })]) {
    let calls = 0;
    const args = evidenceRun(async () => {
      if (++calls === 1) throw Object.assign(new Error(), { name: 'TimeoutError' });
      throw error;
    });
    args.readLog = async () => ({ chunks: [longChunk, evidenceLog], available: true });
    await assert.rejects(analyzeCiJobs(args), err => err === error);
    assert.equal(calls, 2);
  }
});

test('a successful later CI unit preserves the preceding unit timeout diagnosis', async () => {
  const args = evidenceRun(async ({ input }) => {
    if (input.includes(longChunk)) throw Object.assign(new Error(), { name: 'TimeoutError' });
    return unknown;
  });
  args.readLog = async () => ({ chunks: [longChunk, evidenceLog], available: true });
  const report = await analyzeCiJobs(args);
  assert.equal(report.pending, 1);
  assert.match(report.coverage, /模型请求超时/);
});
test('CI does not retry authentication failures or a changed snapshot',async()=>{
  let calls=0,current=true;
  await assert.rejects(generateCiEvidence({generateReview:async()=>{calls++;throw Object.assign(new Error('private'),{status:401});}},options));
  assert.equal(calls,1);calls=0;
  await assert.rejects(generateCiEvidence({generateReview:async()=>{calls++;current=false;throw Object.assign(new Error('private'),{name:'TimeoutError'});}},{...options,isCurrent:async()=>current}),e=>e.code==='snapshot_changed');
  assert.equal(calls,1);
});
const finish=`L1: "stage-b-test-1-hcu-small": {
L2: "result": "failure",
L3: "outputs": {}
L4: }
L5: job_names=$(echo "\${json_needs}" | jq -r 'keys_unsorted[]')
L6: result=$(echo "\${json_needs}" | jq -r --arg j "\${job}" '.[$j].result')
L7: if [[ "\${result}" == "failure" || "\${result}" == "cancelled" ]]; then
L8: exit 1
L9: stage-b-test-1-hcu-small: failure
L10: Process completed with exit code 1.`;
test('Finish needs JSON loop is recognized only with declaration, check, runtime failure and exit',()=>{
  const signals=upstreamStatusSignals(finish);assert.equal(signals.length,1);assert.equal(signals[0].source,'needs-json');
  const summary=summarizeCiJob({results:[],complete:true,upstreamSignals:signals});
  assert.equal(summary.kind,'upstream');assert.match(summary.body,/needs/);assert.doesNotMatch(summary.body,/要求结果为 success/);
  for(const text of [finish.replace('L9: stage-b-test-1-hcu-small: failure',''),finish.replace('== "failure"','!= "failure"'),finish.replace('"result": "failure"','"result": "success"'),finish.replace('exit code 1','exit code 0')]) assert.equal(upstreamStatusSignals(text).length,0);
});
test('old successful CI units are reused while updating derived Finish signals and clipping metadata',async()=>{
  let saved,calls=0,reads=0;
  const args={files:[],jobs:[{id:1,name:'Finish'}],run:{id:9},pr:{head:{sha:'h'},base:{sha:'b'}},repository:'synthetic/ci',
    state:{read:async()=>saved,write:async(_,v)=>{saved=structuredClone(v);}},readLog:async()=>{reads++;return {chunks:[finish],available:true};},
    modelClient:{generateReview:async()=>{calls++;return JSON.stringify({...result,kind:'unknown',evidence:[]});}}};
  await analyzeCiJobs(args);delete saved.records[1].evidenceVersion;saved.records[1].upstreamSignals=[];
  const updated=await analyzeCiJobs(args);assert.equal(calls,1);assert.equal(reads,2);assert.match(updated.body,/上游结果检查失败/);
  await analyzeCiJobs(args);assert.equal(reads,2);
});
test('long line clipping is distinguished from global evidence selection clipping',()=>{
  const unbounded=extractEvidence('x'.repeat(6000));assert.equal(unbounded.clippedLines,1);assert.equal(unbounded.selectionClipped,false);
  const bounded=extractEvidence('AssertionError: x\n'+ 'normal\n'.repeat(50),{maxChars:1});assert.equal(bounded.selectionClipped,true);
});
test('GLM chat sends disabled thinking only when requested; protocol length is typed',async()=>{
  let body;
  const client=createModelClient({AI_API_FORMAT:'openai-chat',AI_MODEL:'GLM-5.3-Flash',AI_API_KEY:'synthetic',AI_BASE_URL:'https://example.invalid/v1'},
    {fetchImpl:async(_,opts)=>{body=JSON.parse(opts.body);return new Response(JSON.stringify({choices:[{finish_reason:'length',message:{role:'assistant',content:''}}]}));}});
  await assert.rejects(client.generateReview({instructions:'s',input:'i',disableThinking:true,maxOutputTokens:6000}),e=>reviewErrorCode(e)==='output_truncated');
  assert.deepEqual(body.thinking,{type:'disabled'});
  await assert.rejects(client.generateReview({instructions:'s',input:'i',maxOutputTokens:6000}));assert.equal(body.thinking,undefined);
});
