import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { WorkbenchDatabase, diffRequirementVersions, type RequirementContent } from '../src/index.ts';

const directory = (prefix: string) => mkdtempSync(join(realpathSync(tmpdir()), prefix));
const base: RequirementContent = {
  title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围',
  acceptanceCriteria: [{ id: 'AC-1', text: '扩容' }], priority: 'high', risk: '低',
};

function fixture(prefix: string) {
  const dir = directory(prefix);
  const database = new WorkbenchDatabase({ dataDirectory: dir });
  return {
    dir, database,
    dispose: () => { database.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test('the environment field is optional, kept verbatim, and absent when only whitespace', () => {
  const { database, dispose } = fixture('wb-env-field-');
  try {
    const without = database.requirements.create({
      requirementKey: 'REQ-401', content: base, actor: 'alice', summary: '初稿',
    });
    // A version written before the field exists keeps its shape: no environment key in the stored content.
    assert.equal('environment' in database.requirements.find(without.id)!.content, false);

    const withEnvironment = database.requirements.create({
      requirementKey: 'REQ-402', content: { ...base, environment: '依赖 MySQL 8 与 Redis；接口 /api/assets/*' },
      actor: 'alice', summary: '环境说明',
    });
    assert.equal(database.requirements.find(withEnvironment.id)!.content.environment,
      '依赖 MySQL 8 与 Redis；接口 /api/assets/*');

    // Whitespace-only is not filled in, and the field is optional on a revision too.
    const revised = database.requirements.update(withEnvironment.id, withEnvironment.revision,
      { ...base, environment: '   ' }, 'alice', '清空环境');
    assert.equal('environment' in database.requirements.find(revised.id)!.content, false);
    // Control characters and oversized text are refused before any write.
    assert.throws(() => database.requirements.create({
      requirementKey: 'REQ-403', content: { ...base, environment: 'a\u0000b' }, actor: 'alice', summary: 's',
    }), /control characters/);
    assert.throws(() => database.requirements.create({
      requirementKey: 'REQ-403', content: { ...base, environment: 'x'.repeat(5_001) }, actor: 'alice', summary: 's',
    }), /exceeds 5,000 characters|exceeds 5000 characters/);
  } finally { dispose(); }
});

test('a filled environment shows up in the version diff as an added field', () => {
  const { database, dispose } = fixture('wb-env-diff-');
  try {
    const requirement = database.requirements.create({
      requirementKey: 'REQ-404', content: base, actor: 'alice', summary: '初稿',
    });
    const revised = database.requirements.update(requirement.id, requirement.revision,
      { ...base, environment: '依赖 MySQL' }, 'alice', '补充环境');
    const diff = diffRequirementVersions(
      database.requirements.version(requirement.id, 1)!,
      database.requirements.version(requirement.id, 2)!,
    );
    assert.deepEqual(diff.summary, { added: 1, modified: 0, deleted: 0, needs_review: 0, unchanged: diff.summary.unchanged });
    assert.deepEqual(diff.changes.map(change => [change.op, change.pointer]), [['added', '/environment']]);
  } finally { dispose(); }
});
