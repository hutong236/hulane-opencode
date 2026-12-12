import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Alert, Badge, Button, Card, Empty, message, Space, Table, Tag, Typography, theme } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  ApiError, deleteTestRun, getIntegrationTestRun, getIntegrationTestRuns, integrationReportUrl,
  integrationSegments, pickDefaultExpanded, purgeTestRuns, startIntegrationTestRun,
  type IntegrationCaseStatus, type IntegrationCaseView, type IntegrationRunView,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';

const { Text, Paragraph } = Typography;

/**
 * The integration test center of WB-023, mounted on the registered /integration route (the placeholder card
 * is gone, no new route). Everything renders from the API verbatim — the suite strip, the run list and the
 * per-case rows all come from the frozen snapshot and the case rows of real runs; without a run the version,
 * the case count and the code SHA stay honest dashes instead of invented values. The poll keeps it live while
 * a run is going; the newest failed run opens by default until the reader expands something themselves.
 */

/** The panel's own words for the run states — deliberately not the runs tree's vocabulary. */
export const INTEGRATION_RUN_TAG: Record<string, { text: string; color: string }> = {
  running: { text: '执行中', color: 'processing' },
  succeeded: { text: '全部通过', color: 'green' },
  failed: { text: '未通过', color: 'red' },
  error: { text: '执行出错', color: 'volcano' },
};

export const INTEGRATION_CASE_TAG: Record<IntegrationCaseStatus, { text: string; color: string }> = {
  passed: { text: '通过', color: 'green' },
  failed: { text: '失败', color: 'red' },
  skipped: { text: '跳过', color: 'default' },
};

/** The service chain of REQ-001 with the dot colors of the shared antd palette. */
const SERVICE_DOTS: Record<string, string> = {
  cmdb: 'blue', automation: 'green', monitoring: 'gold', 'cross-service': 'purple',
};

const MONO: CSSProperties = { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' };

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

function startedAtText(run: IntegrationRunView): string {
  return new Date(run.started_at).toLocaleString('zh-CN', { hour12: false, hourCycle: 'h23' });
}

function durationText(run: IntegrationRunView, now: number): string {
  const end = run.finished_at === null ? now : new Date(run.finished_at).getTime();
  return formatDuration((end - new Date(run.started_at).getTime()) / 1000);
}

function ServiceBadge({ service }: { service: string }): ReactNode {
  const dot = SERVICE_DOTS[service];
  return dot === undefined
    ? <Text style={{ fontSize: 12 }}>{service}</Text>
    : <Badge color={dot} text={<Text style={{ fontSize: 12 }}>{service}</Text>} />;
}

/** The twelve-cell micro bar with its count text; the pending cells shimmer while the run is going. */
function Segments({ run, token, now }: {
  run: IntegrationRunView;
  token: ReturnType<typeof theme.useToken>['token'];
  now: number;
}): ReactNode {
  const segments = integrationSegments(run);
  const pending = segments.filter(segment => segment === 'pending').length;
  const done = run.passed + run.failed + run.skipped;
  const label = run.status === 'running'
    ? `${run.suite.cases.length} 用例：已完成 ${done}，${pending} 未执行`
    : `${run.suite.cases.length} 用例：${run.passed} 通过，${run.failed} 失败${run.skipped > 0 ? `，${run.skipped} 跳过` : ''}`;
  const colors: Record<string, string> = {
    passed: token.colorSuccess, failed: token.colorError,
    skipped: token.colorTextQuaternary, pending: token.colorTextQuaternary,
  };
  const count = run.status === 'running'
    ? <>已完成 <Text strong>{done}</Text>/{run.suite.cases.length}</>
    : <><Text strong>{run.passed}</Text> 通过 · <Text strong>{run.failed}</Text> 失败{run.skipped > 0
      ? <> · <Text strong>{run.skipped}</Text> 跳过</> : null}</>;
  return <Space size={8} wrap>
    <span className="integration-seg" role="img" aria-label={label}>
      {segments.map((segment, index) => (
        <i key={index} className={segment === 'pending' ? 'pending' : undefined}
          style={{ backgroundColor: colors[segment] }} />
      ))}
    </span>
    <Text type="secondary" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{count}</Text>
  </Space>;
}

export function IntegrationTestsPanel(options: {
  /** Test seam: seed the states so the static render can show them without a live fetch. Production mounts
    the panel bare, exactly like every other panel. */
  initialRuns?: IntegrationRunView[] | null;
  initialError?: string;
} = {}) {
  const { token } = theme.useToken();
  const [runs, setRuns] = useState<IntegrationRunView[] | null>(options.initialRuns ?? null);
  const [loadError, setLoadError] = useState(options.initialError ?? '');
  const [startError, setStartError] = useState('');
  const [starting, setStarting] = useState(false);
  // REQ-48:终态运行的删除与历史清理——执行中的运行没有入口，也绝不进入批量集合（后端保证）。
  const [deleting, setDeleting] = useState('');
  const [cleaning, setCleaning] = useState(false);
  const [cleanupError, setCleanupError] = useState('');
  const [messageApi, contextHolder] = message.useMessage();
  // The newest failed run opens by default from the very first render — the static one included.
  const [expanded, setExpanded] = useState<string | null>(
    () => options.initialRuns === undefined || options.initialRuns === null
      ? null : pickDefaultExpanded(options.initialRuns));
  const [details, setDetails] = useState<Record<string, IntegrationCaseView[]>>({});
  const userExpanded = useRef(false);
  const mounted = useRef(true);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal): Promise<void> => {
    try {
      const list = await getIntegrationTestRuns(signal);
      if (mounted.current && !signal?.aborted) {
        setRuns(list);
        setLoadError('');
        // The newest failed run opens by default, until the reader expanded something themselves.
        if (!userExpanded.current) setExpanded(pickDefaultExpanded(list));
      }
    } catch (error) {
      if (signal?.aborted) return;
      if (mounted.current) setLoadError(error instanceof ApiError ? error.message : '测试运行列表读取失败');
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = setInterval(() => {
      setNow(Date.now());
      void refresh();
    }, 3_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [refresh]);

  // The expanded run's case rows reload with every poll, so a going run fills in as it goes.
  useEffect(() => {
    if (expanded === null) return;
    const controller = new AbortController();
    getIntegrationTestRun(expanded, controller.signal).then(detail => {
      if (controller.signal.aborted || !mounted.current) return;
      setDetails(previous => ({ ...previous, [expanded]: detail.cases }));
    }).catch(() => undefined);
    return () => controller.abort();
  }, [expanded, runs]);

  const start = async (): Promise<void> => {
    setStarting(true);
    setStartError('');
    try {
      await startIntegrationTestRun({});
      if (mounted.current) await refresh();
    } catch (error) {
      if (mounted.current) {
        setStartError(error instanceof ApiError ? error.message : '启动运行失败');
      }
    } finally {
      if (mounted.current) setStarting(false);
    }
  };

  // REQ-48:删除一个终态运行（用例明细级联、报告目录后端尽力移除），或按当前时刻清理全部历史运行。
  const remove = async (run: IntegrationRunView): Promise<void> => {
    setDeleting(run.id);
    setCleanupError('');
    try {
      await deleteTestRun(run.id);
      if (!mounted.current) return;
      if (expanded === run.id) setExpanded(null);
      await refresh();
    } catch (error) {
      if (mounted.current) setCleanupError(error instanceof ApiError ? error.message : '删除失败，请重试');
    } finally {
      if (mounted.current) setDeleting('');
    }
  };

  const purge = async (): Promise<void> => {
    setCleaning(true);
    setCleanupError('');
    try {
      const deleted = await purgeTestRuns(new Date().toISOString());
      if (!mounted.current) return;
      void messageApi.success(`已清理 ${deleted} 条`);
      await refresh();
    } catch (error) {
      if (mounted.current) setCleanupError(error instanceof ApiError ? error.message : '清理失败，请重试');
    } finally {
      if (mounted.current) setCleaning(false);
    }
  };

  const running = runs?.some(run => run.status === 'running') ?? false;
  const latest = runs?.[0] ?? null;
  const expandedRun = runs?.find(run => run.id === expanded) ?? null;
  const expandedCases = expanded !== null ? details[expanded] : undefined;
  const failedServices = [...new Set((expandedCases ?? [])
    .filter(entry => entry.status === 'failed').map(entry => entry.service))];
  const firstFailure = (expandedCases ?? []).find(entry => entry.status === 'failed')?.error ?? null;

  const caseColumns: ColumnsType<IntegrationCaseView> = [
    { title: '用例', key: 'case', ellipsis: true,
      render: (_, entry: IntegrationCaseView) => {
        const declared = expandedRun?.suite.cases.find(item => item.id === entry.case_id);
        return <Text strong={entry.status === 'failed'} style={{ fontSize: 13 }}>
          {entry.case_id}{declared ? ` · ${declared.title}` : ''}
        </Text>;
      } },
    { title: '关联服务', key: 'service', width: 150,
      render: (_, entry: IntegrationCaseView) => <ServiceBadge service={entry.service} /> },
    { title: '结果', key: 'status', width: 80,
      render: (_, entry: IntegrationCaseView) => {
        const tag = INTEGRATION_CASE_TAG[entry.status];
        return <Tag color={tag.color}>{tag.text}</Tag>;
      } },
    { title: '耗时', key: 'duration', width: 90,
      render: (_, entry: IntegrationCaseView) => <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
        {entry.duration_ms === null ? '—' : `${(entry.duration_ms / 1000).toFixed(1)}s`}
      </Text> },
    { title: '错误原因', key: 'error', width: 360, ellipsis: { showTitle: true },
      render: (_, entry: IntegrationCaseView) => entry.status === 'failed'
        ? <Text type="danger" style={{ fontSize: 12 }} title={entry.error ?? ''} ellipsis>
            {entry.error ?? '—'}</Text>
        : entry.status === 'skipped'
          ? <Text type="secondary" style={{ fontSize: 12 }} title={entry.error ?? ''} ellipsis>
              {entry.error ?? '—'}</Text>
          : <Text type="secondary" style={{ fontSize: 12 }}>—</Text> },
  ];

  const runColumns: ColumnsType<IntegrationRunView> = [
    { title: '运行', key: 'id', ellipsis: true,
      render: (_, run: IntegrationRunView) => <div>
        <Text strong style={{ ...MONO, fontSize: 13 }}>{run.id.slice(0, 8)}</Text>
        <div><Text type="secondary" style={{ fontSize: 12 }}>套件 v{run.suite_version}</Text></div>
      </div> },
    { title: '状态', key: 'status', width: 100,
      render: (_, run: IntegrationRunView) => {
        const tag = INTEGRATION_RUN_TAG[run.status] ?? { text: run.status, color: 'default' };
        return run.status === 'running'
          ? <Tag color={tag.color}><Badge color={token.colorInfo} text={tag.text} /></Tag>
          : <Tag color={tag.color}>{tag.text}</Tag>;
      } },
    { title: '用例结果', key: 'segments', width: 230,
      render: (_, run: IntegrationRunView) => <Segments run={run} token={token} now={now} /> },
    { title: '代码 SHA', key: 'sha', width: 110,
      render: (_, run: IntegrationRunView) => <Text style={{ ...MONO, fontSize: 12 }} title={run.code_commit_sha}>
        {run.code_commit_sha.slice(0, 8)}</Text> },
    { title: '开始时间', key: 'started', width: 150,
      render: (_, run: IntegrationRunView) => <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
        {startedAtText(run)}</Text> },
    { title: '耗时', key: 'duration', width: 80,
      render: (_, run: IntegrationRunView) => <Text type="secondary" style={{ ...MONO, fontSize: 12 }}>
        {durationText(run, now)}</Text> },
    { title: '报告', key: 'reports', width: 120,
      render: (_, run: IntegrationRunView) => run.status === 'running'
        ? <Text type="secondary" style={{ fontSize: 12 }}>—</Text>
        : <Space size={4}>
            <Button type="link" size="small" style={{ padding: 0, fontSize: 12, height: 22 }}
              href={integrationReportUrl(run.id, 'junit.xml')} title="junit.xml" download
              aria-label={`下载运行 ${run.id.slice(0, 8)} 的 junit.xml 报告`}>xml</Button>
            <Button type="link" size="small" style={{ padding: 0, fontSize: 12, height: 22 }}
              href={integrationReportUrl(run.id, 'report.json')} title="report.json" download
              aria-label={`下载运行 ${run.id.slice(0, 8)} 的 report.json 报告`}>json</Button>
          </Space> },
    { title: '操作', key: 'actions', width: 80,
      render: (_, run: IntegrationRunView) => run.status === 'running'
        ? <Text type="secondary" style={{ fontSize: 12 }}>—</Text>
        : <ConfirmAction size="small" danger label="删除" okText="确认删除"
            title={`确认删除运行 ${run.id.slice(0, 8)}？`}
            description="删除该终态运行及其用例明细与报告目录，不可恢复。"
            ariaLabel={`删除运行 ${run.id.slice(0, 8)}`} loading={deleting === run.id}
            disabled={deleting === run.id}
            onConfirm={() => void remove(run)} /> },
  ];

  const suiteStrip = <div className="integration-suite-strip">
    <Text type="secondary" style={{ fontSize: 12 }}>
      套件 <Text strong>req-001-e2e{latest === null ? '' : ` · v${latest.suite_version}`}</Text>
    </Text>
    <span aria-label="验证链路 cmdb 到 automation 到 monitoring" style={{ display: 'inline-flex', gap: 5, alignItems: 'center' }}>
      <Badge color={SERVICE_DOTS.cmdb} text={<Text type="secondary" style={{ fontSize: 12 }}>cmdb</Text>} />
      <Text type="secondary" aria-hidden="true">→</Text>
      <Badge color={SERVICE_DOTS.automation} text={<Text type="secondary" style={{ fontSize: 12 }}>automation</Text>} />
      <Text type="secondary" aria-hidden="true">→</Text>
      <Badge color={SERVICE_DOTS.monitoring} text={<Text type="secondary" style={{ fontSize: 12 }}>monitoring</Text>} />
    </span>
    <Text type="secondary" style={{ fontSize: 12 }}>
      {latest === null ? '用例数 —' : `${latest.suite.cases.length} 用例`}
    </Text>
    <Text type="secondary" style={{ fontSize: 12 }}>
      当前代码 {latest === null
        ? <Text strong>—</Text>
        : <Text strong style={MONO}>{latest.code_commit_sha.slice(0, 8)}</Text>}
    </Text>
    {runs !== null && runs.length > 0 && <Text type="secondary" style={{ fontSize: 12, marginLeft: 'auto' }}
      aria-label="运行统计">
      共 {runs.length} 次运行 · <Text strong>{runs.filter(run => run.status === 'succeeded').length}</Text> 全部通过
      · <Text strong style={{ color: token.colorError }}>{runs.filter(run => run.status === 'failed').length}</Text> 未通过
      · <Text strong>{runs.filter(run => run.status === 'error').length}</Text> 执行出错
    </Text>}
  </div>;

  return <>{contextHolder}<Card size="small" aria-label="集成测试中心"
    title={<Space size={8}>集成测试中心 <Tag>WB-023 · REQ-001 业务链路验证</Tag></Space>}
    extra={<Space size={8}>
      <ConfirmAction size="small" danger label="清理全部历史运行" okText="确认清理"
        title="确认清理全部历史运行？"
        description="删除全部已结束运行（全部通过/未通过/执行出错）及其用例明细与报告目录；执行中的运行不受影响，不可恢复。"
        ariaLabel="清理全部历史运行" loading={cleaning} disabled={cleaning}
        onConfirm={() => void purge()} />
      <Button size="small" aria-label="刷新测试运行列表" onClick={() => void refresh()}>刷新</Button>
      <Button type="primary" size="small" loading={starting}
        disabled={running || loadError !== ''}
        title={loadError !== '' ? '列表不可读，暂不能启动' : running ? '套件执行中，暂不可再次启动' : undefined}
        aria-label={running ? '套件执行中，暂不可再次启动'
          : loadError !== '' ? '运行完整套件 req-001-e2e（列表不可读，暂不能启动）' : '运行完整套件 req-001-e2e'}
        onClick={() => void start()}>运行完整套件</Button>
    </Space>}>
    {loadError !== '' && <Alert type="error" showIcon role="alert" style={{ marginBottom: 12 }}
      aria-label="测试运行列表读取失败提示" message="测试运行列表读取失败"
      description={<div>
        <Paragraph type="secondary" style={{ marginBottom: 8 }}>{loadError} 列表不可读时不允许启动新运行，避免产生无归属结果。</Paragraph>
        <Button size="small" aria-label="重试读取测试运行列表" onClick={() => void refresh()}>重试</Button>
      </div>} />}
    {startError !== '' && <Alert type="warning" showIcon role="alert" style={{ marginBottom: 12 }} closable
      aria-label="重复启动被拒绝提示" message={startError === '已有执行中的套件运行' ? '已有执行中的套件运行' : '启动被拒绝'}
      description={startError === '已有执行中的套件运行'
        ? '尚有未结束的套件运行，重复触发已拒绝（409），结束后可再次发起。'
        : startError}
      onClose={() => setStartError('')} />}
    {cleanupError !== '' && <Alert type="warning" showIcon role="alert" style={{ marginBottom: 12 }} closable
      aria-label="清理或删除失败提示" message={cleanupError} onClose={() => setCleanupError('')} />}
    {runs === null && loadError === ''
      ? <div className="integration-state-body" aria-busy="true">{suiteStrip}
          <Table size="small" rowKey="id" aria-label="测试运行列表加载中" pagination={false}
            loading columns={runColumns} dataSource={[]} locale={{ emptyText: ' ' }} /></div>
      : runs !== null && runs.length === 0 && loadError === ''
        ? <div className="integration-state-body">{suiteStrip}
            <div style={{ flex: 1, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
              <Empty description="尚无运行记录" aria-label="尚无运行记录" />
              <Paragraph type="secondary" style={{ textAlign: 'center', fontSize: 12 }}>
                还没有运行记录，点击右上角『运行完整套件』开始第一次验证
              </Paragraph>
            </div>
          </div>
        : runs !== null && <>
          {suiteStrip}
          <Table size="small" rowKey="id" aria-label="测试运行列表，最新在上" pagination={false}
            dataSource={runs} columns={runColumns}
            rowClassName={(run: IntegrationRunView) =>
              run.status === 'failed' || run.status === 'error' ? 'integration-run-fail' : ''}
            expandable={{
              expandedRowKeys: expanded === null ? [] : [expanded],
              onExpand: (open, run) => {
                userExpanded.current = true;
                setExpanded(open ? (run as IntegrationRunView).id : null);
              },
              expandedRowRender: () => expandedRun === null ? null : <Space direction="vertical" size={8}
                style={{ width: '100%' }}>
                {(expandedRun.status === 'failed' || expandedRun.status === 'error') &&
                  failedServices.length > 0 && <Alert type="error" showIcon role="alert" aria-label="失败定位"
                    message={<span>失败定位：{failedServices.map(service =>
                      <Badge key={service} color={SERVICE_DOTS[service] ?? 'default'}
                        text={<Text strong style={{ fontSize: 13 }}>{service}</Text>} />)}</span>}
                    description={<Text type="secondary" style={{ fontSize: 12 }}>{firstFailure}</Text>} />}
                {expandedRun.error !== null && failedServices.length === 0 && <Alert type="warning" showIcon
                  role="alert" aria-label="运行错误说明" message="执行出错"
                  description={<Text type="secondary" style={{ fontSize: 12 }}>{expandedRun.error}</Text>} />}
                <Text type="secondary" style={{ fontSize: 12 }}>
                  用例明细 · req-001-e2e v{expandedRun.suite_version} · {expandedRun.suite.cases.length} 条
                </Text>
                <Table size="small" rowKey="case_id" aria-label={`用例明细 ${expandedRun.id.slice(0, 8)}`}
                  pagination={false} columns={caseColumns}
                  dataSource={expandedCases ?? []}
                  loading={expandedCases === undefined}
                  locale={{ emptyText: '尚未执行任何用例' }}
                  rowClassName={(entry: IntegrationCaseView) =>
                    entry.status === 'failed' ? 'integration-case-fail' : ''} />
              </Space>,
            }} />
        </>}
  </Card></>;
}
