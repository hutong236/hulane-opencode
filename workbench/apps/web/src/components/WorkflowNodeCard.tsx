import {
  ApiOutlined, BranchesOutlined, CheckCircleOutlined, CheckSquareOutlined, CodeOutlined,
  DatabaseOutlined, EditOutlined, ForkOutlined, InboxOutlined, PauseCircleOutlined,
  ProjectOutlined, RobotOutlined,
} from '@ant-design/icons';
import type { ComponentType } from 'react';
import type { WorkflowNodeViewModel } from './workflow-canvas';

/**
 * The workflow designer's node card of REQ-27 (WB-027 CP2), the visual vocabulary of the approved
 * design (design.md §4): an instrument card with the group's colored spine, an icon chip, the kind
 * title over the mono key, and the payload summary line. Each environment kind carries its honest state
 * badge (REQ-37 D6 收窄: agent 只读代理, mcp 校验执行, project_task 暂无执行器) — the card never
 * presents a step as something it is not. Purely presentational: no hooks, no router, no canvas
 * library — the custom nodeType inside the designer panel wraps it and the unit tests render it directly.
 */

const NODE_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  InboxOutlined, EditOutlined, CheckSquareOutlined, BranchesOutlined, DatabaseOutlined,
  CodeOutlined, CheckCircleOutlined, PauseCircleOutlined, ForkOutlined, RobotOutlined,
  ApiOutlined, ProjectOutlined,
};

export function WorkflowNodeCardView({
  vm, selected = false, invalid = false, connecting = false,
}: {
  vm: WorkflowNodeViewModel;
  selected?: boolean;
  /** The node carries a publish-validation error: the red inset bar of the integration-panel precedent. */
  invalid?: boolean;
  /** The canvas is in connect mode with this node as the edge's source. */
  connecting?: boolean;
}) {
  const Icon = NODE_ICONS[vm.icon] ?? InboxOutlined;
  const classes = [
    'wf-node',
    `wf-node-${vm.group.id}`,
    selected ? 'wf-node-selected' : '',
    invalid ? 'wf-node-invalid' : '',
    connecting ? 'wf-node-connecting' : '',
  ].filter(entry => entry !== '').join(' ');
  return <div className={classes} role="button" tabIndex={0} aria-label={vm.ariaLabel}
    data-step-key={vm.key}>
    <div className="wf-node-chip" aria-hidden="true"><Icon /></div>
    <div className="wf-node-body">
      <div className="wf-node-title-row">
        <span className="wf-node-title">{vm.title}</span>
        {vm.badge !== null && <span className={vm.group.id === 'env' ? 'wf-node-badge wf-node-badge-honest' : 'wf-node-badge'}>{vm.badge}</span>}
      </div>
      <div className="wf-node-key">{vm.key}</div>
      <div className="wf-node-summary">{vm.summary}</div>
    </div>
  </div>;
}
