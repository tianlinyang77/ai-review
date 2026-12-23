import test from 'node:test';
import assert from 'node:assert/strict';
import { isRestrictedCi, renderRestrictedCi } from '../src/ci-publication.mjs';

test('restricted publication recognizes gate names, workflow paths and scan steps', () => {
  for (const name of ['Quality Gate', 'quality-gate', '质量门禁', 'sensitive fields', 'audit-hygon-platform']) assert(isRestrictedCi({ name }));
  assert(isRestrictedCi({ name: 'CI', path: '.github/workflows/quality_gate.yml@main' }));
  assert(isRestrictedCi({ name: 'CI' }, [{ name: 'checks', steps: [{ name: '敏感字段扫描' }] }]));
  assert.equal(isRestrictedCi({ name: 'PR Test (HCU)' }, [{ name: 'Unit tests' }]), false);
});

test('gate publication never echoes generated text, citations, filenames, names or escaped secrets', () => {
  const sensitive = 'confidential-marker-XYZ';
  const body = renderRestrictedCi({ run: { id: 12, name: `Quality Gate ${sensitive}`, head_sha: sensitive,
    html_url: `https://github.com/org/repo/actions/runs/12?token=${sensitive}#${sensitive}` },
    failed: [{ id: 1, name: sensitive }], result: { complete: 1, pending: 0,
      body: `<details>${sensitive} api\\_key=secret&amp;value 文件/${sensitive}.py</details>`, coverage: sensitive,
      publicJobs: [{ id: 1, complete: true, categories: ['代码', sensitive] }] } });
  assert.doesNotMatch(body, /confidential-marker|secret&amp;value|api\\_key|<details>|文件\//);
  assert.match(body, /问题分类：代码/); assert.match(body, /分析完成不代表门禁通过/);
  assert.match(body, /https:\/\/github.com\/org\/repo\/actions\/runs\/12\)/);
});

test('restricted publication refuses untrusted URLs and preserves pending status', () => {
  for (const html_url of ['https://evil.test/secret', 'https://secret@github.com/org/repo/actions/runs/12', 'javascript:secret', 'https://github.com/org/repo/actions/runs/99']) {
    const body = renderRestrictedCi({ run: { id: 12, html_url }, failed: [{ id: 1 }], result: { complete: 0, pending: 1 } });
    assert.doesNotMatch(body, /secret|evil\.test|runs\/99/);
    assert.match(body, /未完成 1 个/);
  }
});
