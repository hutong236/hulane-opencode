import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { WorkflowNodeCardView } from '../src/components/WorkflowNodeCard.js';
import { nodeViewModel } from '../src/components/workflow-canvas.js';

/**
 * The designer's node card at the component level (REQ-27 WB-027 CP2): rendered server-side, so the
 * accessibility surface (role, tabindex, aria-label), the honest per-kind state badge, the group color
 * classes and the validation-error marker are asserted on real markup — no DOM, no canvas library.
 */

const render = (element: ReturnType<typeof createElement>): string => renderToStaticMarkup(element);

test('the card exposes the accessibility baseline on its markup', () => {
  const vm = nodeViewModel({ key: 'gate-1', kind: 'gate', payload: { gate_kind: 'approval' }, dependsOn: ['intake-1'] });
  const html = render(createElement(WorkflowNodeCardView, { vm }));
  assert.ok(html.includes('role="button"'));
  assert.ok(html.includes('tabindex="0"'));
  assert.ok(html.includes('aria-label="门禁 gate-1，gate，依赖 1 项"'));
  assert.ok(html.includes('wf-node-control'));
  assert.ok(html.includes('data-step-key="gate-1"'));
  // The @ant-design/icons component renders to its own class form on the static markup.
  assert.ok(html.includes('anticon-pause-circle'));
});

test('environment kinds carry their honest per-kind state badge (REQ-37 D6 收窄)', () => {
  for (const [kind, payload, badge] of [
    ['agent', { agent: 'worker-a' }, '只读代理'],
    ['mcp', { server: 'helper' }, '校验执行'],
    ['project_task', { project: 'cmdb' }, '暂无执行器'],
  ] as const) {
    const vm = nodeViewModel({ key: `e-${kind}`, kind, payload, dependsOn: ['x'] });
    const html = render(createElement(WorkflowNodeCardView, { vm }));
    assert.ok(html.includes('wf-node-env'));
    assert.ok(html.includes('wf-node-badge-honest'));
    assert.ok(html.includes(badge));
    assert.ok(vm.ariaLabel.includes(badge));
  }
});

test('delegate kinds carry the 委托 dot only with an instruction, collab kinds none', () => {
  const instructed = nodeViewModel({ key: 'd1', kind: 'intake', payload: { instruction: '分析' } });
  const instructedHtml = render(createElement(WorkflowNodeCardView, { vm: instructed }));
  assert.ok(instructedHtml.includes('>委托<'));
  assert.ok(instructedHtml.includes('wf-node-delegate'));

  const plain = nodeViewModel({ key: 'd2', kind: 'review' });
  const plainHtml = render(createElement(WorkflowNodeCardView, { vm: plain }));
  assert.ok(!plainHtml.includes('wf-node-badge-honest'));
  assert.ok(!plainHtml.includes('>委托<'));

  const collab = nodeViewModel({ key: 'w1', kind: 'worktree' });
  const collabHtml = render(createElement(WorkflowNodeCardView, { vm: collab }));
  assert.ok(collabHtml.includes('wf-node-collab'));
  assert.ok(!collabHtml.includes('wf-node-badge'));
});

test('selected, invalid and connecting states switch the card classes', () => {
  const vm = nodeViewModel({ key: 'n1', kind: 'code', payload: { command: 'x' } });
  const base = render(createElement(WorkflowNodeCardView, { vm }));
  assert.ok(!base.includes('wf-node-selected'));
  assert.ok(!base.includes('wf-node-invalid'));
  const selected = render(createElement(WorkflowNodeCardView, { vm, selected: true }));
  assert.ok(selected.includes('wf-node-selected'));
  // The invalid flag flows through the view model (the aria label) and the class (the red inset bar).
  const invalidVm = nodeViewModel({ key: 'n1', kind: 'code', payload: { command: 'x' } }, { invalid: true });
  const invalid = render(createElement(WorkflowNodeCardView, { vm: invalidVm, invalid: true }));
  assert.ok(invalid.includes('wf-node-invalid'));
  assert.ok(invalid.includes('校验错误'));
  const connecting = render(createElement(WorkflowNodeCardView, { vm, connecting: true }));
  assert.ok(connecting.includes('wf-node-connecting'));
});

test('the mono key and the payload summary render on the card body', () => {
  const vm = nodeViewModel({ key: 'pr-1', kind: 'project_task', payload: { project: 'cmdb' } });
  const html = render(createElement(WorkflowNodeCardView, { vm }));
  assert.ok(html.includes('wf-node-key">pr-1'));
  assert.ok(html.includes('project cmdb'));
  assert.ok(html.includes('wf-node-summary'));
});
