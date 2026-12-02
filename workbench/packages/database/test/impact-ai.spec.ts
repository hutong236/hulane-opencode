import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseAiRecommendation } from '../src/index.ts';

const ids = new Set(['p1-cmdb', 'p2-auto', 'p3-watch']);

const answer = (payload: unknown): string => JSON.stringify(payload);
const fenced = (payload: unknown): string => '思考如下：\n\n```json\n' + JSON.stringify(payload, null, 2) + '\n```\n以上。';

test('a well-formed answer yields recommendations; unknown and duplicate ids are skipped', () => {
  const parsed = parseAiRecommendation(answer({ projects: [
    { id: 'p1-cmdb', reason: '资产模型直接相关', confidence: 'high', scope: '数据模型与接口' },
    { id: 'p-unknown', reason: '编造的项目', confidence: 'high', scope: 'x' },
    { id: 'p1-cmdb', reason: '重复', confidence: 'low', scope: 'x' },
    { id: 'p2-auto', reason: '发布链路相关', confidence: 'medium', scope: '发布' },
  ] }), ids);
  assert.deepEqual(parsed.recommendations, [
    { projectId: 'p1-cmdb', reason: '资产模型直接相关', confidence: 'high', scope: '数据模型与接口' },
    { projectId: 'p2-auto', reason: '发布链路相关', confidence: 'medium', scope: '发布' },
  ]);
  assert.equal(parsed.error, undefined);
});

test('a JSON object inside a markdown fence is found, even with prose around it', () => {
  const parsed = parseAiRecommendation(fenced([
    { id: 'p3-watch', reason: '指标采集相关', confidence: 'low', scope: '观测' },
  ]), ids);
  assert.deepEqual(parsed.recommendations, [
    { projectId: 'p3-watch', reason: '指标采集相关', confidence: 'low', scope: '观测' },
  ]);
});

test('malformed entries are skipped entry by entry', () => {
  const parsed = parseAiRecommendation(answer({ projects: [
    { id: 'p1-cmdb', reason: '', confidence: 'high', scope: 'x' },
    { id: 'p2-auto', reason: 'r', confidence: 'certain', scope: 'x' },
    { id: 'p3-watch', reason: 42, confidence: 'low', scope: 'x' },
    'not an object',
    { id: 'p3-watch', reason: '唯一可用的一条', confidence: 'low', scope: '观测' },
  ] }), ids);
  assert.deepEqual(parsed.recommendations.map(row => row.projectId), ['p3-watch']);
});

test('an answer that is not the expected object degrades with a reason', () => {
  for (const bad of ['', '我觉得是 CMDB', '{"projects": "不是数组"}', '{"nope": true}', '```json\n[1,2]\n```', '{"projects":[{"id":"p1-cmdb","reason":"r","confidence":"nope","scope":"s"}]}']) {
    const parsed = parseAiRecommendation(bad, ids);
    assert.deepEqual(parsed.recommendations, [], bad.slice(0, 40));
    assert.ok(parsed.error && parsed.error.length > 0, bad.slice(0, 40));
  }
});

test('reasons and scopes are trimmed and length-capped', () => {
  const parsed = parseAiRecommendation(answer({ projects: [
    { id: 'p1-cmdb', reason: '  有空格的理由  ', confidence: 'high', scope: '  范围  ' },
  ] }), ids);
  assert.equal(parsed.recommendations[0].reason, '有空格的理由');
  assert.equal(parsed.recommendations[0].scope, '范围');
  const tooLong = parseAiRecommendation(answer({ projects: [
    { id: 'p1-cmdb', reason: 'x'.repeat(501), confidence: 'high', scope: 's' },
  ] }), ids);
  assert.deepEqual(tooLong.recommendations, []);
});
