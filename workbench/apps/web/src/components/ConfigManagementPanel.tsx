import { useCallback, useEffect, useReducer, useState } from 'react';
import { Alert, Button, Card, Empty, Input, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import type { TableColumnsType } from 'antd';
import {
  ApiError, createConfigDraft, discardConfigDraft, getConfigBackups, getConfigDiff, getConfigDraft,
  getConfigScan, getMcpProbe, getProjects, listConfigAuditEvents, purgeConfigAuditEvents,
  restoreConfiguration, saveConfiguration, updateConfigDraft,
  type ConfigAuditEventView, type ConfigBackupEntryView, type ConfigBackupListView, type ConfigDiffView,
  type ConfigScanArtifactEntry, type McpProbeView, type RegisteredProject,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';
import {
  PROTECTED_TAG_HINT, alertTypeOf, applyMcpDisabled, artifactGroups, backupRows, diffRows,
  draftDisabledOf, globalSourceRows, mcpRows, parseDraftText, protectionLine, reduceConfigPanel,
  reduceDraftEditor, type ConfigPanelEvent, type ConfigPanelState, type DraftEditorEvent,
  type DraftEditorState, type McpRow,
} from './config-management';

const { Text } = Typography;

const entryColumns: TableColumnsType<ConfigScanArtifactEntry> = [
  { title: '名称', dataIndex: 'name', key: 'name', render: (value: string) => <Text code>{value}</Text> },
  {
    title: '形态', dataIndex: 'form', key: 'form',
    render: (value: ConfigScanArtifactEntry['form']) => value === 'directory' ? <Tag>目录</Tag> : <Tag>文件</Tag>,
  },
  {
    title: '说明', dataIndex: 'description', key: 'description',
    render: (value: string, entry) => value || (entry.frontmatter === 'unreadable'
      ? <Text type="warning">frontmatter 无法读取</Text> : <Text type="secondary">—</Text>),
  },
  {
    title: '权限规则', dataIndex: 'permissions', key: 'permissions',
    render: (rules: ConfigScanArtifactEntry['permissions'], entry) => entry.frontmatter === 'parsed'
      ? <Space size={4} wrap>{rules.length === 0
        ? <Text type="secondary">无声明</Text>
        : rules.map((rule, index) => <Tag key={index} aria-label={`权限 ${rule.action} ${rule.resource} ${rule.effect}`}>
          {rule.action} · {rule.effect}</Tag>)}</Space>
      : <Text type="secondary">未解析</Text>,
  },
  {
    title: '风险', dataIndex: 'highRisk', key: 'highRisk',
    render: (value: boolean) => value
      ? <Tag color="red" aria-label="高危：shell 通配放行">高危</Tag>
      : <Tag color="green">正常</Tag>,
  },
];

/** The skipped-entry names each inventory carries (C1); rendered under the inventory card title. */
const skippedColumn = (inventory: { skipped: Array<{ name: string; reason: string }> } | null) =>
  inventory !== null && inventory.skipped.length > 0
    ? <Alert style={{ marginTop: 8 }} type="warning" showIcon
      message="部分条目未列入清单"
      description={inventory.skipped.map(entry =>
        <div key={entry.name}><Text code>{entry.name}</Text>：{entry.reason === 'subdirectory'
          ? '位于子目录' : entry.reason === 'not_markdown' ? '不是顶层 .md 文件' : '文件名不合法'}</div>)} />
    : undefined;

/** The host-layer tag color per state; preset palette only, no custom colors. */
const HOST_TAG_COLOR: Record<McpRow['host']['kind'], string | undefined> = {
  connected: 'green', pending: 'gold', disabled: 'default', failed: 'red', needs_auth: 'gold',
  not_probed: 'default', not_held: 'default', query_failed: 'orange',
};

/**
 * The MCP table: the configuration-derived state, the host-layer state and the start/stop control live
 * in separate columns. The protected row renders no switch anywhere — probing is all it ever gets (D1).
 * The switch's checked state follows the draft text when a draft exists, so the control shows the
 * pending intent, not a state on disk.
 */
const buildMcpColumns = (
  toggleAction: (row: McpRow, disabled: boolean) => void,
  draftDisabled: Record<string, boolean> | null,
): TableColumnsType<McpRow> => [
  { title: '条目', dataIndex: 'name', key: 'name', render: (value: string) => <Text code>{value}</Text> },
  {
    title: '类型', key: 'type',
    render: (_value: unknown, row: McpRow) => row.entry.remote
      ? <Tag color="purple" aria-label="远端来源">remote 远端</Tag>
      : row.entry.type === 'local' ? <Tag>local 本地 stdio</Tag> : <Tag color="orange">类型未知</Tag>,
  },
  {
    title: '命令形状', dataIndex: 'shape', key: 'shape',
    render: (value: string) => <Text code>{value}</Text>,
  },
  {
    title: '配置派生状态', key: 'disabled',
    render: (_value: unknown, row: McpRow) => row.entry.disabled
      ? <Tag color="orange" aria-label={`配置派生 disabled ${row.name}`}>disabled 已停用</Tag>
      : <Tag color="green" aria-label={`配置派生 启用 ${row.name}`}>启用（配置派生）</Tag>,
  },
  {
    title: '宿主状态', key: 'host',
    render: (_value: unknown, row: McpRow) => <Tag color={HOST_TAG_COLOR[row.host.kind]}
      aria-label={`宿主状态 ${row.name} ${row.host.label}`}>{row.host.label}</Tag>,
  },
  {
    title: '启停', key: 'toggle',
    render: (_value: unknown, row: McpRow) => {
      if (row.entry.protectedEntry) {
        return <Text type="secondary" aria-label={`受保护条目无启停控件 ${row.name}`}>无启停控件</Text>;
      }
      const checked = draftDisabled !== null && row.name in draftDisabled
        ? draftDisabled[row.name] : row.entry.disabled;
      return <Switch size="small" aria-label={`启停 ${row.name}`} checked={checked}
        checkedChildren="停用" unCheckedChildren="启用"
        onChange={(next: boolean) => toggleAction(row, next)} />;
    },
  },
  {
    title: '保护', key: 'protection',
    render: (_value: unknown, row: McpRow) => !row.entry.protectedEntry
      ? <Tag>非受保护</Tag>
      : row.baseline === 'ok'
        ? <Tag color="red" title={PROTECTED_TAG_HINT} aria-label={`受保护 · 基线一致，${PROTECTED_TAG_HINT}`}>受保护 · 基线一致</Tag>
        : row.baseline === 'missing'
          ? <Tag color="red" title={PROTECTED_TAG_HINT} aria-label={`受保护 · 缺失，${PROTECTED_TAG_HINT}`}>受保护 · 缺失</Tag>
          : row.baseline === 'disabled'
            ? <Tag color="red" title={PROTECTED_TAG_HINT} aria-label={`受保护 · 已停用，${PROTECTED_TAG_HINT}`}>受保护 · 已停用</Tag>
            : <Tag color="red" title={PROTECTED_TAG_HINT} aria-label={`受保护 · 与基线冲突，${PROTECTED_TAG_HINT}`}>受保护 · 与基线冲突</Tag>,
  },
];

const DRAFT_STATUS_LABELS: Record<DraftEditorState['status'], string> = {
  idle: '无草稿', draft: '草稿（未改动）', dirty: '草稿（本地改动）',
  conflict: '冲突', refused: '已被拒绝',
};

/** The write-audit trail's row view: the summary fields the settings panel shows, nothing that carries a path. */
const auditColumns: TableColumnsType<ConfigAuditEventView> = [
  { title: '时间', dataIndex: 'created_at', key: 'created_at', width: 170,
    render: (value: string) => <Text type="secondary" style={{ fontSize: 12 }}>{value}</Text> },
  { title: '范围', dataIndex: 'scope', key: 'scope', width: 80,
    render: (value: ConfigAuditEventView['scope']) => <Tag>{value}</Tag> },
  { title: '操作', dataIndex: 'operation', key: 'operation', width: 80,
    render: (value: ConfigAuditEventView['operation']) => <Tag>{value}</Tag> },
  { title: '结果', dataIndex: 'result', key: 'result', width: 90,
    render: (value: ConfigAuditEventView['result']) => value === 'succeeded'
      ? <Tag color="green" aria-label="审计结果 成功">成功</Tag>
      : <Tag color="red" aria-label="审计结果 拒绝">拒绝</Tag> },
  { title: '拒绝原因', dataIndex: 'reason', key: 'reason',
    render: (value: string | null) => value === null
      ? <Text type="secondary">—</Text> : <Text code>{value}</Text> },
  { title: '操作者', dataIndex: 'actor', key: 'actor', width: 100 },
];

const isConflictReason = (reason: string): boolean =>
  reason === 'baseline_conflict' || reason === 'draft_revision_conflict';

/** The WB-026 CP2 panel: read-only discovery above, the guarded draft/save/restore surface below. */
export function ConfigManagementPanel() {
  const [projects, setProjects] = useState<RegisteredProject[] | null>(null);
  const [projectsError, setProjectsError] = useState('');
  const [projectId, setProjectId] = useState('');
  const [state, dispatch] = useReducer(
    (current: ConfigPanelState, event: ConfigPanelEvent) => reduceConfigPanel(current, event),
    { status: 'idle' } as ConfigPanelState,
  );
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, dispatchDraft] = useReducer(
    (current: DraftEditorState, event: DraftEditorEvent) => reduceDraftEditor(current, event),
    { status: 'idle', text: '' } as DraftEditorState,
  );
  const [diff, setDiff] = useState<{ forRevision: number; diff: ConfigDiffView } | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [backups, setBackups] = useState<ConfigBackupListView | null>(null);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [probe, setProbe] = useState<McpProbeView | null>(null);
  const [probeLoading, setProbeLoading] = useState(false);
  // REQ-51: the write-audit trail, first shown on this panel, and its destructive batch purge.
  const [auditEvents, setAuditEvents] = useState<ConfigAuditEventView[] | null>(null);
  const [auditLoading, setAuditLoading] = useState(false);
  const [purgingAudit, setPurgingAudit] = useState(false);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    getProjects(controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setProjects(rows);
      setProjectId(current => current || rows[0]?.id || '');
    }).catch(error => {
      if (controller.signal.aborted) return;
      setProjects([]);
      setProjectsError(error instanceof ApiError ? error.message : '无法读取项目列表');
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!projectId) {
      dispatch({ type: 'reset' });
      return;
    }
    const controller = new AbortController();
    dispatch({ type: 'load' });
    getConfigScan(projectId, controller.signal).then(scan => {
      if (controller.signal.aborted) return;
      dispatch({ type: 'loaded', scan });
    }).catch(error => {
      if (controller.signal.aborted) return;
      dispatch({ type: 'failed', message: error instanceof ApiError ? error.message : '无法读取配置发现结果' });
    });
    return () => controller.abort();
  }, [projectId, reloadKey]);

  // A project switch ends the local draft session: the new project has its own (or no) draft.
  useEffect(() => {
    setDiff(null);
    setBackups(null);
    setProbe(null);
    setNotice(null);
    setAuditEvents(null);
    dispatchDraft({ type: 'reset' });
    if (!projectId) return;
    const controller = new AbortController();
    getConfigDraft(projectId, controller.signal).then(record => {
      if (controller.signal.aborted) return;
      dispatchDraft({ type: 'loaded', text: JSON.stringify(record.content, null, 2), revision: record.revision });
    }).catch(() => {
      if (controller.signal.aborted) return;
      dispatchDraft({ type: 'reset' });
    });
    return () => controller.abort();
  }, [projectId]);

  const rescan = useCallback(() => setReloadKey(value => value + 1), []);

  // The host-layer liveness probe (CP3): one GET, no body, no path from the page. It starts nothing —
  // if the Workbench holds no OpenCode server, the answer says so and nothing is started to ask one.
  const probeAction = useCallback(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setProbeLoading(true);
    setNotice(null);
    getMcpProbe(projectId, controller.signal).then(answer => {
      if (controller.signal.aborted) return;
      setProbe(answer);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setNotice({ type: 'error', message: error instanceof ApiError ? error.message : '宿主活性探测失败' });
    }).finally(() => {
      if (!controller.signal.aborted) setProbeLoading(false);
    });
  }, [projectId]);

  // The start/stop click edits the draft text and nothing else: the draft's own create/update →
  // diff → save chain is the only way it can reach the file, with every guard of that chain intact.
  const toggleMcpAction = useCallback((row: McpRow, disabled: boolean) => {
    if (!projectId) return;
    if (draft.status === 'idle') {
      setNotice({ type: 'error', message: '启停经配置草稿生效：请先创建草稿或在草稿文本中包含该条目后再切换' });
      return;
    }
    const applied = applyMcpDisabled(draft.text, row.name, disabled);
    if (!applied.ok) {
      setNotice({ type: 'error', message: applied.message });
      return;
    }
    dispatchDraft({ type: 'edit', text: applied.text });
    setNotice({ type: 'success', message:
      `已把 ${row.name} 的 disabled 改为 ${disabled}（仅草稿）；保存前请先读取差异并确认无拒绝` });
  }, [projectId, draft]);

  const refusalOf = (error: unknown, fallback: string): { message: string; reason: string } => {
    if (error instanceof ApiError && error.reason !== undefined) return { message: error.message, reason: error.reason };
    return { message: error instanceof ApiError ? error.message : fallback, reason: '' };
  };

  const applyRefusal = (error: unknown, fallback: string): void => {
    const refusal = refusalOf(error, fallback);
    if (refusal.reason && isConflictReason(refusal.reason)) {
      dispatchDraft({ type: 'conflict', message: refusal.message, reason: refusal.reason });
    } else {
      dispatchDraft({ type: 'refused', message: refusal.message, reason: refusal.reason });
    }
  };

  const createDraftAction = useCallback(() => {
    if (!projectId) return;
    const parsed = parseDraftText(draft.text);
    if (!parsed.valid) return;
    void (async () => {
      try {
        const record = await createConfigDraft(projectId, parsed.value as Record<string, unknown>);
        dispatchDraft({ type: 'created', text: JSON.stringify(record.content, null, 2), revision: record.revision });
        setNotice({ type: 'success', message: '草稿已创建；保存前请先读取差异' });
        setDiff(null);
      } catch (error) {
        applyRefusal(error, '草稿创建失败');
      }
    })();
  }, [projectId, draft]);

  const persistDraftAction = useCallback(() => {
    if (!projectId || draft.status === 'idle') return;
    const parsed = parseDraftText(draft.text);
    if (!parsed.valid) return;
    void (async () => {
      try {
        const record = await updateConfigDraft(projectId, {
          content: parsed.value as Record<string, unknown>, expectedRevision: draft.revision,
        });
        dispatchDraft({ type: 'saved_to_server', text: JSON.stringify(record.content, null, 2),
          revision: record.revision });
        setNotice({ type: 'success', message: '草稿已保存到工作台；保存到磁盘前请先读取差异' });
        setDiff(null);
      } catch (error) {
        applyRefusal(error, '草稿保存失败');
      }
    })();
  }, [projectId, draft]);

  const discardDraftAction = useCallback(() => {
    if (!projectId) return;
    void (async () => {
      try {
        await discardConfigDraft(projectId);
        dispatchDraft({ type: 'discarded' });
        setDiff(null);
        setNotice({ type: 'success', message: '草稿已丢弃；未写入任何配置文件' });
      } catch (error) {
        setNotice({ type: 'error', message: refusalOf(error, '草稿丢弃失败').message });
      }
    })();
  }, [projectId]);

  const loadDiffAction = useCallback(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setDiffLoading(true);
    setNotice(null);
    getConfigDiff(projectId, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setDiff({ forRevision: draft.status === 'idle' ? 0 : draft.revision, diff: result });
    }).catch(error => {
      if (controller.signal.aborted) return;
      setNotice({ type: 'error', message: refusalOf(error, '差异读取失败').message });
    }).finally(() => {
      if (!controller.signal.aborted) setDiffLoading(false);
    });
  }, [projectId, draft]);

  const saveToDiskAction = useCallback(() => {
    if (!projectId) return;
    setNotice(null);
    saveConfiguration(projectId).then(result => {
      dispatchDraft({ type: 'discarded' });
      setDiff(null);
      setNotice({ type: 'success', message: `保存完成；内容哈希 ${result.contentSha256.slice(0, 12)}；` +
        `备份 ${result.backupFile === null ? '（此前无配置文件，未生成备份）' : result.backupFile}` });
    }).catch(error => {
      applyRefusal(error, '受控保存失败');
    });
  }, [projectId]);

  const loadBackupsAction = useCallback(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setBackupsLoading(true);
    setNotice(null);
    getConfigBackups(projectId, controller.signal).then(list => {
      if (controller.signal.aborted) return;
      setBackups(list);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setNotice({ type: 'error', message: refusalOf(error, '备份列表读取失败').message });
    }).finally(() => {
      if (!controller.signal.aborted) setBackupsLoading(false);
    });
  }, [projectId]);

  const restoreAction = useCallback((entry: ConfigBackupEntryView) => {
    if (!projectId || backups === null) return;
    setNotice(null);
    restoreConfiguration(projectId, {
      timestamp: entry.timestamp, expectedContentSha256: backups.currentSha256,
    }).then(result => {
      setNotice({ type: 'success', message: `恢复完成；文件哈希 ${result.contentSha256.slice(0, 12)}` });
      void (async () => {
        try { setBackups(await getConfigBackups(projectId)); } catch { /* the next manual read retries */ }
      })();
    }).catch(error => {
      // The restore runs even without a draft session, so its refusal lands in the notice area.
      setNotice({ type: 'error', message: refusalOf(error, '受控恢复失败').message });
    });
  }, [projectId, backups]);

  // REQ-51: the write-audit trail read (the read-only route, zero writes) and its destructive purge.
  // The purge names `before` as the current moment — the ask can never reach past it — and answers the
  // count it removed; a purged interval's chain is not reconstructible, which the confirm says in the open.
  const loadAuditAction = useCallback(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setAuditLoading(true);
    setNotice(null);
    listConfigAuditEvents(projectId, controller.signal).then(rows => {
      if (controller.signal.aborted) return;
      setAuditEvents(rows);
    }).catch(error => {
      if (controller.signal.aborted) return;
      setAuditEvents(null);
      setNotice({ type: 'error', message: error instanceof ApiError ? error.message : '审计事件读取失败' });
    }).finally(() => {
      if (!controller.signal.aborted) setAuditLoading(false);
    });
  }, [projectId]);

  const purgeAuditAction = useCallback(() => {
    if (!projectId) return;
    setPurgingAudit(true);
    setNotice(null);
    purgeConfigAuditEvents(projectId, new Date().toISOString()).then(deleted => {
      setNotice({ type: 'success', message: `已清理 ${deleted} 条项目范围配置审计事件；清理不产生审计事件，清理后的区间不可回溯` });
      const controller = new AbortController();
      listConfigAuditEvents(projectId, controller.signal).then(rows => {
        if (!controller.signal.aborted) setAuditEvents(rows);
      }).catch(() => { /* the next manual read retries */ });
    }).catch(error => {
      setNotice({ type: 'error', message: error instanceof ApiError ? error.message : '审计清理失败' });
    }).finally(() => setPurgingAudit(false));
  }, [projectId]);

  const scan = state.status === 'ready' ? state.scan : null;
  const errorChecks = scan?.checks.filter(check => check.level !== 'ok') ?? [];
  const groups = scan ? artifactGroups(scan) : [];
  const draftText = draft.text;
  const draftParse = parseDraftText(draftText);
  // What the draft text says about each entry's disabled flag; null while there is no readable draft,
  // in which case the switch shows the configuration-derived state of the last scan instead.
  const draftDisabled = draft.status === 'idle' ? null : draftDisabledOf(draftText);
  const rows = scan ? mcpRows(scan, probe) : [];
  const mcpColumns = buildMcpColumns(toggleMcpAction, draftDisabled);
  const draftEditable = draft.status !== 'idle';
  const diffCurrent = diff !== null && draft.status !== 'idle' && diff.forRevision === draft.revision ? diff.diff : null;
  const saveAllowed = draftEditable && diffCurrent !== null && !diffCurrent.conflict &&
    diffCurrent.protection.refusalReasons.length === 0;

  const diffColumns: TableColumnsType<ReturnType<typeof diffRows>[number]> = [
    { title: '操作', dataIndex: 'opLabel', key: 'op', width: 80,
      render: (value: string, row) => <Tag color={row.op === 'removed' ? 'red' : row.op === 'added' ? 'green' : 'orange'}
        aria-label={`差异 ${value} ${row.path}`}>{value}</Tag> },
    { title: '路径', dataIndex: 'path', key: 'path', render: (value: string) => <Text code>{value}</Text> },
    { title: '改动前', dataIndex: 'before', key: 'before', render: (value: string) => <Text code>{value}</Text> },
    { title: '改动后', dataIndex: 'after', key: 'after', render: (value: string) => <Text code>{value}</Text> },
  ];

  const backupColumns: TableColumnsType<ReturnType<typeof backupRows>[number]> = [
    { title: '备份文件', dataIndex: 'file', key: 'file', render: (value: string) => <Text code>{value}</Text> },
    { title: '时间戳', dataIndex: 'timestampLabel', key: 'timestampLabel' },
    { title: '内容哈希', dataIndex: 'sha256', key: 'sha256',
      render: (value: string) => <Text code aria-label={`备份内容哈希 ${value.slice(0, 12)}`}>{value.slice(0, 12)}…</Text> },
    {
      title: '恢复', key: 'restore', width: 140,
      render: (_value: unknown, row) => <Button size="small"
        aria-label={`恢复备份 ${row.timestampLabel}`}
        onClick={() => restoreAction({ file: row.file, timestamp: row.timestamp, sha256: row.sha256 })}>
        恢复</Button>,
    },
  ];

  return <Card title={<Space><span>配置管理</span><Tag>WB-026 CP1 + CP2</Tag></Space>}
    className="config-management-panel"
    extra={<Space>
      {scan !== null && <Tag aria-label="配置发现零写入声明">发现零写入</Tag>}
      {projects !== null && projects.length > 0
        ? <Select aria-label="选择项目" value={projectId || undefined} style={{ minWidth: 220 }}
          onChange={value => setProjectId(value)}
          options={projects.map(project => ({ value: project.id, label: project.name }))} />
        : undefined}
      <Button aria-label="重新扫描（只读）" onClick={rescan}>重新扫描（只读）</Button>
    </Space>}>
    {projects === null && <Text aria-label="配置管理加载中">正在读取已登记项目…</Text>}
    {projectsError && <Alert type="error" showIcon message="项目列表读取失败" description={projectsError} />}
    {projects !== null && projects.length === 0 && !projectsError &&
      <Empty description="尚未登记项目；登记项目后可查看其配置清单" />}
    {scan !== null && <>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Alert type="info" showIcon message="配置发现（只读）与配置草稿（受控写入）"
          description={<span>{scan.declarations.notice}
            {' '}草稿保存在工作台进程内，API 重启即丢弃；保存与恢复先经差异呈现，保护键改动与基线冲突
            以固定原因拒绝并零写入。</span>} />
        {errorChecks.length > 0
          ? errorChecks.map((check, index) =>
            <Alert key={`${check.code}-${index}`} type={alertTypeOf(check)} showIcon
              message={check.code} description={check.message} />)
          : <Alert type="success" showIcon message="配置未发现异常" />}
        <Card size="small" title={<Space wrap><span>配置写入审计（{auditEvents?.length ?? 0}）</span>
          <Tag aria-label="审计清理边界声明">清理按当前时刻截断 · global 行不在清理面 · 清理不产生审计事件</Tag></Space>}>
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Space wrap>
              <Button aria-label="读取配置审计事件（只读）" onClick={loadAuditAction} loading={auditLoading}>
                读取审计事件</Button>
              <ConfirmAction size="small" danger label="清理配置审计" okText="确认清理"
                title="确认清理项目范围配置审计事件？"
                description="删除当前时刻之前的全部 scope=project 审计行；global 行不在清理面；清理本身不产生审计事件，清理后的区间不可回溯（不可恢复）。"
                ariaLabel="清理配置审计" loading={purgingAudit} disabled={purgingAudit}
                onConfirm={() => void purgeAuditAction()} />
            </Space>
            {auditEvents !== null && (auditEvents.length === 0
              ? <Empty description="尚无配置写入审计事件；受控保存与恢复会逐次留痕" />
              : <Table<ConfigAuditEventView> size="small" rowKey="id" pagination={{ pageSize: 8 }}
                columns={auditColumns} dataSource={auditEvents} aria-label="配置写入审计表" />)}
          </Space>
        </Card>
        <Card size="small" title={`Skills（${groups[0].inventory?.entries.length ?? 0}）`}>
          <InventoryBody group={groups[0]} />
          {skippedColumn(groups[0].inventory)}
        </Card>
        <Card size="small" title={`Commands（${groups[1].inventory?.entries.length ?? 0}）`}>
          <InventoryBody group={groups[1]} />
          {skippedColumn(groups[1].inventory)}
        </Card>
        <Card size="small" title={`Agents（${groups[2].inventory?.entries.length ?? 0}）`}>
          <InventoryBody group={groups[2]} />
          {skippedColumn(groups[2].inventory)}
        </Card>
        <Card size="small" title={<Space wrap><span>MCP 条目（{rows.length}）</span>
          <Tag aria-label="状态边界声明">配置派生状态 ≠ 宿主活性状态</Tag></Space>}>
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Space wrap>
              <Button aria-label="探测宿主活性（只读）" onClick={probeAction} loading={probeLoading}>
                探测宿主活性（只读）</Button>
              {probe === null
                ? <Tag aria-label="探测状态">未探测</Tag>
                : probe.reason === 'held'
                  ? <Tag color="green" aria-label="探测状态">已探测 · 持有 OpenCode 服务（{(probe.servers ?? []).length} 条）</Tag>
                  : probe.reason === 'no_server'
                    ? <Tag color="orange" aria-label="探测状态">已探测 · 未持有 OpenCode 服务</Tag>
                    : <Tag color="orange" aria-label="探测状态">已探测 · 持有但宿主查询失败</Tag>}
            </Space>
            <Text type="secondary" aria-label="探测边界声明">
              活性探测为宿主层只读查询，仅在工作台持有该项目 OpenCode 服务时逐条目返回宿主状态；
              未持有时如实呈现未持有状态，不会为探测启动 OpenCode 服务或任何 MCP 进程，不执行任何条目声明的命令，
              响应不含凭据与本地路径。下表「配置派生状态」来自 CP1 配置扫描，与「宿主状态」分开呈现、互不替代。
            </Text>
            {rows.length === 0
              ? <Empty description="项目配置中没有声明 MCP 条目" />
              : <Table<McpRow> size="small" rowKey="key" pagination={false} columns={mcpColumns} dataSource={rows} />}
            <Text type="secondary" aria-label="受保护条目提示">{PROTECTED_TAG_HINT}；改动 mcp.servers.hulane-control
              条目本体、删除 hulane-control_* 最终 deny 或 shell-ask 基线的草稿一律被保存引擎拒绝；
              受保护条目仅探测呈现，不提供启停控件。</Text>
            <Text type="secondary" aria-label="启停生效路径说明">
              非保护条目启停 = 切换后修改配置草稿文本中的 disabled 字段，经「创建/更新草稿 → 读取差异 → 受控保存」
              链生效并留备份；切换本身不写盘、不启停任何进程。
            </Text>
            <Alert type={scan.project.protection.status === 'ok' ? 'success' : 'warning'}
              showIcon message={protectionLine(scan)} />
          </Space>
        </Card>
        <Card size="small" title="全局来源">
          <Table size="small" rowKey="key" pagination={false}
            columns={[
              { title: '来源', dataIndex: 'label', key: 'label' },
              { title: '状态', dataIndex: 'state', key: 'state' },
              { title: '明细', dataIndex: 'detail', key: 'detail' },
            ]}
            dataSource={globalSourceRows(scan)} />
        </Card>
        <Card size="small" title="模型目录与诊断摘要">
          <Space direction="vertical" size="small" style={{ width: '100%' }}>
            <Text>Provider {scan.catalog.providers.length} 个；凭据只读取键名：
              {scan.catalog.auth.providers.length === 0
                ? '（无）'
                : scan.catalog.auth.providers.map(id => <Tag key={id} aria-label={`凭据 Provider ${id}`}>{id}</Tag>)}
            </Text>
            <Text>Hulane 诊断状态：<Tag color={scan.hulane.status === 'ready' ? 'green' : 'orange'}>{scan.hulane.status}</Tag>
              安装器可用：{scan.hulane.installer.available ? '是' : '否'}</Text>
          </Space>
        </Card>
        <Card size="small" title="配置草稿与受控保存（WB-026 CP2）">
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <Space wrap>
              <Tag aria-label="草稿状态">{DRAFT_STATUS_LABELS[draft.status]}</Tag>
              {draft.status !== 'idle' && <Tag aria-label="草稿版本">版本 {draft.revision}</Tag>}
              <Tag aria-label="草稿存储声明">进程内 · API 重启丢弃</Tag>
            </Space>
            {notice !== null && <Alert type={notice.type} showIcon message={notice.message} />}
            {draft.status === 'conflict' &&
              <Alert type="warning" showIcon message="基线或版本冲突" description={draft.message} />}
            {draft.status === 'refused' &&
              <Alert type="error" showIcon message="操作被拒绝（固定原因）" description={draft.message} />}
            <Input.TextArea aria-label="配置草稿内容" value={draftText} rows={10}
              placeholder="此处的 JSON 对象将作为配置草稿；仅改动非受保护键且基线一致时可受控保存。"
              onChange={event => dispatchDraft({ type: 'edit', text: event.target.value })} />
            <Text type={draftParse.valid ? 'secondary' : 'warning'} aria-label="草稿格式状态">
              {draftParse.valid ? '草稿文本是合法的 JSON 对象' : '草稿文本不是合法的 JSON 对象，无法创建或保存'}
            </Text>
            <Space wrap>
              <Button aria-label="创建配置草稿" onClick={createDraftAction}
                disabled={draft.status !== 'idle' || !draftParse.valid}>创建草稿</Button>
              <Button aria-label="读取配置草稿" onClick={() => {
                const controller = new AbortController();
                getConfigDraft(projectId, controller.signal).then(record => {
                  dispatchDraft({ type: 'loaded', text: JSON.stringify(record.content, null, 2),
                    revision: record.revision });
                  setDiff(null);
                }).catch(error => {
                  setNotice({ type: 'error', message: refusalOf(error, '草稿读取失败').message });
                });
              }}>读取草稿</Button>
              <Button aria-label="保存草稿修改到工作台" onClick={persistDraftAction}
                disabled={!draftEditable || !draftParse.valid}>保存草稿修改</Button>
              <Button aria-label="读取配置差异" onClick={loadDiffAction} loading={diffLoading}
                disabled={!draftEditable}>读取差异</Button>
              {/* The diff is mandatory before a disk save (the delta's 先呈现差异), and the save
                engine itself guards every protected key; no extra confirm popover is needed. */}
              <Button aria-label="受控保存到磁盘" type="primary" onClick={saveToDiskAction}
                disabled={!saveAllowed}>保存到磁盘</Button>
              <Button aria-label="丢弃配置草稿" danger onClick={discardDraftAction}
                disabled={!draftEditable}>丢弃草稿</Button>
            </Space>
            {diffCurrent !== null && <>
              {diffCurrent.conflict &&
                <Alert type="warning" showIcon message="基线冲突：磁盘文件在草稿基线之后被外部修改，保存会被拒绝" />}
              {diffCurrent.protection.refusalReasons.length > 0 &&
                <Alert type="error" showIcon message="此草稿包含受保护键改动，保存将被拒绝"
                  description={diffCurrent.protection.refusalReasons.join('；')} />}
              {diffCurrent.changes.length === 0 && !diffCurrent.conflict
                ? <Alert type="success" showIcon message="草稿与磁盘配置一致，没有差异" />
                : <Table size="small" rowKey="key" pagination={false} columns={diffColumns}
                  dataSource={diffRows(diffCurrent.changes)} aria-label="配置差异表" />}
            </>}
            <Card size="small" title={`备份列表与受控恢复（${backups?.backups.length ?? 0}）`}>
              <Space direction="vertical" size="small" style={{ width: '100%' }}>
                <Space wrap>
                  <Button aria-label="读取备份列表" onClick={loadBackupsAction} loading={backupsLoading}>读取备份列表</Button>
                  {backups !== null && <Text type="secondary">当前磁盘内容哈希：
                    <Text code>{backups.currentSha256.slice(0, 12)}…</Text></Text>}
                </Space>
                {backups !== null && (backups.backups.length === 0
                  ? <Empty description="尚无配置备份；受控保存会先为现有文件创建时间戳备份" />
                  : <Table size="small" rowKey="key" pagination={false} columns={backupColumns}
                    dataSource={backupRows(backups.backups)} aria-label="配置备份表" />)}
              </Space>
            </Card>
          </Space>
        </Card>
      </Space>
    </>}
    {state.status === 'loading' && <Text aria-label="配置发现加载中">正在扫描配置（只读）…</Text>}
    {state.status === 'error' && <Alert type="error" showIcon message="配置发现读取失败"
      description={<Space direction="vertical"><Text>{state.message}</Text>
        <Button onClick={rescan}>重试加载</Button></Space>} />}
  </Card>;
}

function InventoryBody({ group }: { group: ReturnType<typeof artifactGroups>[number] }) {
  const inventory = group.inventory;
  if (inventory === null || inventory.state !== 'listed') {
    return <Space><Tag>{inventory?.state === 'unreadable' ? '无法读取' : '缺失'}</Tag>
      <Text type="secondary">项目 .opencode/{group.key} 无可读清单</Text></Space>;
  }
  return <Table<ConfigScanArtifactEntry> size="small" rowKey="name" pagination={false}
    columns={entryColumns} dataSource={inventory.entries} />;
}
