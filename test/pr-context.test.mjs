import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPrRepositoryContext, extractRepositoryContextSignals, repositoryContextForBatch,
} from '../src/pr-context.mjs';
import { makeBatches } from '../src/pr-review.mjs';

test('local call definitions survive competing imports and a long module header', async () => {
  const files = [
    { filename: 'pkg/early.py', patch: '+import pkg.one\n+import pkg.two\n+import pkg.three' },
    { filename: 'pkg/plugin.py', patch: [
      '@@ -1,3 +1,6 @@',
      ' from .tools import (',
      '     existing,',
      '+    decorate as wrap,  # new callback',
      ' )',
      '+@wrap(previous, key)',
      '+def plugin(): pass',
    ].join('\n') },
  ];
  const calls = [];
  const tools = '# module header\n'.repeat(80) + 'def decorate(previous, key, fn):\n    return fn';
  const octokit = { rest: { repos: { async getContent({ path, ref }) {
    calls.push({ path, ref });
    if (path !== 'pkg/tools.py') throw Object.assign(new Error('missing'), { status: 404 });
    return { data: { content: tools } };
  } } } };
  const entries = await buildPrRepositoryContext({
    octokit, owner: 'org', repo: 'repo', baseSha: 'base', files, maxSearchSignals: 0,
  });
  assert.ok(calls.length <= 6);
  assert.deepEqual(calls[0], { path: 'pkg/tools.py', ref: 'base' });
  assert.ok(calls.every(call => call.ref === 'base'));
  const [batch] = makeBatches(files).batches;
  const context = repositoryContextForBatch(batch, entries);
  assert.match(context, /81: def decorate\(previous, key, fn\)/);
  assert.ok(entries.every(entry => entry.excerpt.length <= 2600));
  assert.ok(context.length <= 12000);
});

test('only imports used by added calls get priority, including a single-line alias', () => {
  const files = [{ filename: 'pkg/app.py', patch: [
    '-from .old import load as acquire',
    ' from .legacy import stop',
    '-stop()',
    '+from .current import start, load as acquire',
    '+value = acquire("demo")',
  ].join('\n') }];
  const { imports } = extractRepositoryContextSignals(files, { maxImports: 1 });
  assert.equal(imports.length, 1);
  assert.equal(imports[0].path, 'pkg/current.py');
  assert.ok(imports[0].terms.includes('load'));
  assert.ok(!imports[0].terms.includes('start'));
});

test('the batch excerpt cap includes separators between files', () => {
  const batch = { files: [{ filename: 'app.py' }], text: '' };
  const entries = ['a.py', 'b.py'].map(filename => ({
    filename, origins: ['app.py'], score: 120, terms: [], kinds: ['import'], excerpt: '1: text',
  }));
  const full = repositoryContextForBatch(batch, entries);
  assert.match(full, /FILE: b.py/);
  const capped = repositoryContextForBatch(batch, entries, { maxChars: full.length - 1 });
  assert.match(capped, /FILE: a.py/);
  assert.doesNotMatch(capped, /FILE: b.py/);
});
