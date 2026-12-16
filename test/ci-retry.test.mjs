import test from 'node:test';
import assert from 'node:assert/strict';
import {generateCiEvidence,analyzeCiJobs} from '../src/ci-analysis.mjs';
import {upstreamStatusSignals,summarizeCiJob,resolveCiQuote,decodeCiEvidence} from '../src/ci-summary.mjs';
import {createModelClient} from '../src/model-client.mjs';
import {extractEvidence} from '../src/ci-evidence.mjs';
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
test('CI returns timeout to the adaptive splitter immediately, while schema retries remain finite',async()=>{
  for(const [output,expected] of [[()=>{throw Object.assign(new Error('private'),{name:'TimeoutError'});},'timeout'],[()=>'{','ci_schema_invalid'],[()=>JSON.stringify({...result,evidence:['L99: invented']}),'ci_evidence_invalid']]){
    let calls=0;
    await assert.rejects(generateCiEvidence({generateReview:async()=>{calls++;return output();}},options),e=>reviewErrorCode(e)===expected);
    assert.equal(calls,expected==='timeout'?1:2);
  }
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
