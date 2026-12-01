import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/** One Node version, read everywhere: nvm and CI read .nvmrc; Railway
 * (Railpack) reads RAILPACK_NODE_VERSION first, which .railway/railway.ts
 * sets from .nvmrc, then package.json engines. If they drift, a deploy runs
 * a Node nobody tested. */

const root = new URL('..', import.meta.url);
const read = (p: string) => readFileSync(new URL(p, root), 'utf8');

function major(v: string): number {
  const m = /(\d+)/.exec(v);
  assert.ok(m, `no version number in ${JSON.stringify(v)}`);
  return Number(m[1]);
}

test('.nvmrc, package.json engines, and CI name the same Node line', () => {
  const nvmrc = read('.nvmrc').trim();
  const engines = (JSON.parse(read('package.json')) as { engines: { node: string } }).engines.node;
  assert.match(engines, /^>=\d+$/, 'engines.node is a floor like ">=26"; Railpack deploys that major');
  assert.equal(major(engines), major(nvmrc), `engines ${engines} and .nvmrc ${nvmrc} disagree`);
  assert.equal(major(nvmrc) % 2, 0, 'production runs an even (LTS) Node line');
  assert.match(read('.github/workflows/ci.yml'), /node-version-file: \.nvmrc/);
});

test('the Node running these tests meets engines', () => {
  const engines = (JSON.parse(read('package.json')) as { engines: { node: string } }).engines.node;
  assert.ok(
    major(process.version) >= major(engines),
    `running Node ${process.version}, but package.json needs ${engines}. Run "nvm use" in this folder.`,
  );
});

/** Node's test runner starts one worker per core unless told otherwise, and
 * every worker loads tsx and its own PGlite. Three runs at once on a 16-core
 * Mac meant about fifty workers, no idle CPU and 44 GB (2026-11-30). The npm
 * scripts cap it; this keeps the cap from being dropped. */
test('every npm script that runs the test runner caps its workers at four or fewer', () => {
  const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
  const runners = Object.entries(scripts).filter(([, cmd]) => /(^|\s)--test(\s|$)/.test(cmd));
  assert.ok(runners.length >= 1, 'no npm script runs node --test');
  for (const [name, cmd] of runners) {
    const m = /(^|\s)--test-concurrency=(\d+)(\s|$)/.exec(cmd);
    assert.ok(m, `script "${name}" runs node --test without --test-concurrency=N`);
    const workers = Number(m[2]);
    assert.ok(workers >= 1 && workers <= 4, `script "${name}" asks for ${workers} workers; keep it at 4 or fewer`);
  }
});

test('Railway takes its Node version from .nvmrc and no longer has railway.json', () => {
  const iac = read('.railway/railway.ts');
  assert.match(iac, /RAILPACK_NODE_VERSION: nodeVersion\(\)/);
  assert.match(iac, /readFileSync\(new URL\("\.\.\/\.nvmrc", import\.meta\.url\)/);
  assert.match(iac, /export const partial = "web";/, 'the file owns only the web service');
  assert.doesNotMatch(iac, /\b(postgres|slack-cards)\(/, 'Postgres and slack-cards are managed elsewhere');
  assert.throws(() => read('railway.json'), /ENOENT/, 'railway.json (Config as Code) is retired');
});

