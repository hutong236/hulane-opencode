import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  collectContentSignals, interfacePathMatches, matchImpact,
  type ImpactProjectInput, type RequirementContent,
} from '../src/index.ts';

const content = (environment?: string): RequirementContent => ({
  title: 'CMDB 扩容', background: '背景', goal: '目标', scope: '范围',
  ...(environment === undefined ? {} : { environment }),
  acceptanceCriteria: [{ id: 'AC-1', text: '资产模型扩展到 10 倍' }], priority: 'high', risk: '低',
});

// The ids carry the registry order (ties in the rules break by id), so the expected order is readable.
const CMDB = project('p1-cmdb', 'cmdb', 'CMDB', { capability: ['cmdb', 'asset-model'], dependency: ['mysql', 'redis'] }, ['/api/assets/*']);
const AUTO = project('p2-auto', 'automation', 'Automation', { capability: ['automation'], dependency: ['git'] }, ['/api/deploy/*']);
const WATCH = project('p3-watch', 'monitoring', 'Monitoring', { capability: ['monitoring'], dependency: [] }, ['/api/metrics/*']);
const PLAIN = project('p4-plain', 'docs', 'Docs', { capability: [], dependency: [] });
const ALL = [CMDB, AUTO, WATCH, PLAIN];

function project(id: string, slug: string, name: string, tags: { capability: string[]; dependency?: string[] }, interfaces: string[] = []): ImpactProjectInput {
  return { project: { id, slug, name }, tags: { capability: tags.capability, dependency: tags.dependency ?? [] }, interfaces };
}

test('the environment field alone recommends the three projects, each with its own reason', () => {
  const matches = matchImpact(content('扩容依赖 MySQL 8 与 Redis；发布经由 Automation 的 /api/deploy/pipeline 触发，指标由 Monitoring 的 /api/metrics/node 采集'), ALL);
  assert.deepEqual(matches.map(match => match.projectId), ['p1-cmdb', 'p2-auto', 'p3-watch'], 'best first, and the project without signals is absent');
  const cmdb = matches.find(match => match.projectId === 'p1-cmdb')!;
  // The title already says CMDB, and the environment names both dependencies; strongest evidence first.
  assert.deepEqual(cmdb.evidence.map(hit => [hit.kind, hit.value, hit.pointer]), [
    ['capability', 'cmdb', '/title'],
    ['dependency', 'mysql', '/environment'], ['dependency', 'redis', '/environment'],
    ['name', 'cmdb', '/title'],
  ]);
  const auto = matches.find(match => match.projectId === 'p2-auto')!;
  // Stronger evidence first: the capability tag outranks the interface prefix.
  assert.deepEqual(auto.evidence.map(hit => [hit.kind, hit.value]), [
    ['capability', 'automation'], ['interface', '/api/deploy/*'], ['name', 'automation'],
  ]);
  // Every field neutral: even the title must not carry a project name.
  const neutral: RequirementContent = {
    title: '文档整理', background: '背景', goal: '目标', scope: '范围',
    environment: '纯文档工作，无服务依赖', acceptanceCriteria: [{ id: 'AC-9', text: '整理完成' }],
    priority: 'low', risk: '低',
  };
  assert.deepEqual(matchImpact(neutral, ALL), []);
});

test('signals are collected from every field, with pointers in the diff engine style', () => {
  const deep: RequirementContent = {
    title: 'title', background: '需要 automation 审批', goal: 'goal', scope: 'scope',
    acceptanceCriteria: [{ id: 'AC-2', text: '资产模型 capability 由 monitoring 观测' }], priority: 'low', risk: 'risk',
  };
  const signals = collectContentSignals(deep);
  const find = (token: string) => signals.filter(signal => signal.token === token).map(signal => signal.pointer);
  assert.deepEqual(find('automation'), ['/background']);
  assert.deepEqual(find('capability'), ['/acceptanceCriteria[id=AC-2]/text']);
  assert.deepEqual(find('monitoring'), ['/acceptanceCriteria[id=AC-2]/text']);
  // A path that is not in the content is not a signal.
  assert.equal(find('/api/deploy/pipeline').length, 0);
  const withPath = matchImpact({ ...deep, environment: '调用 /api/Metrics/Node 接口' }, [WATCH]);
  assert.equal(withPath.length, 1);
  // The AC text names monitoring (a capability hit), the environment names a path (an interface hit).
  assert.deepEqual(withPath[0].evidence.map(hit => [hit.kind, hit.pointer]), [
    ['capability', '/acceptanceCriteria[id=AC-2]/text'], ['interface', '/environment'],
    ['name', '/acceptanceCriteria[id=AC-2]/text'],
  ]);
});

test('interface patterns match the path and everything below it, in both writings', () => {
  for (const pattern of ['/api/assets', '/api/assets/*']) {
    assert.equal(interfacePathMatches(pattern, '/api/assets'), true, pattern);
    assert.equal(interfacePathMatches(pattern, '/api/assets/123'), true, pattern);
    assert.equal(interfacePathMatches(pattern, '/api/assetsX'), false, pattern);
    assert.equal(interfacePathMatches(pattern, '/api/other'), false, pattern);
  }
});

test('a Chinese project name is found inside a Han run, along with its slug', () => {
  const named = project('p-gateway', 'gateway', '网关服务', { capability: [], dependency: [] });
  const matches = matchImpact({
    title: '网关服务扩容方案', background: 'gateway 集群改造', goal: 'goal', scope: 'scope',
    acceptanceCriteria: [], priority: 'low', risk: 'risk',
  }, [named]);
  assert.equal(matches.length, 1);
  // The title's Han run contains the Chinese name; the background names the slug in ASCII.
  assert.deepEqual(matches[0].evidence.map(hit => [hit.kind, hit.pointer]), [
    ['name', '/background'], ['name', '/title'],
  ]);
});

test('a project without tags or interfaces is never flagged, however loud the requirement is', () => {
  const loud = content('cmdb automation monitoring mysql redis /api/assets');
  assert.deepEqual(matchImpact(loud, [PLAIN]), []);
  assert.equal(matchImpact(loud, ALL).some(match => match.projectId === 'p4-plain'), false);
});

test('tokens do not match partially: redis does not match redisson, cmdb does not match cmdbx', () => {
  const fancier = project('p-x', 'x', 'X', { capability: ['cmdbx'], dependency: ['redisson'] });
  assert.deepEqual(matchImpact(content('依赖 redis 与 cmdb'), [fancier]), []);
});

test('the same input gives the same answer, whatever order the projects come in', () => {
  const text = '依赖 mysql 与 /api/assets，由 automation 触发';
  const first = JSON.stringify(matchImpact(content(text), ALL));
  for (let run = 0; run < 5; run++) {
    assert.equal(JSON.stringify(matchImpact(content(text), [...ALL].reverse())), first);
  }
});
