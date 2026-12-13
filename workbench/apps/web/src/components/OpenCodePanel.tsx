import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Divider, Drawer, Empty, Input, Space, Tag, Typography } from 'antd';
import {
  abortOpenCodeSession, ApiError, createOpenCodeSession, deleteOpencodeSession, getOpenCodeMessages,
  getOpenCodePermissions, getOpenCodeServer, listOpenCodeSessions, replyOpenCodePermission,
  sendOpenCodePrompt, startOpenCodeServer, stopOpenCodeServer, streamSessionEvents,
  type OpenCodeMessageView, type OpenCodePermissionView, type OpenCodeServerStatus,
  type OpenCodeSessionView, type RecordedSession,
} from '../api/client';
import { ConfirmAction } from './UiPrimitives';
import type { RegisteredProject } from '../api/client';

const { Text, Paragraph } = Typography;

/** How the project's OpenCode server is, in words. Every state the API can name has its own. */
const SERVER_STATE_TEXT: Record<string, string> = {
  running: '运行中',
  stopped: '已停止',
  exited: '已退出',
  orphaned: '遗留进程未证实',
  detached: '已放手（他人启动）',
  unavailable: '无法连接',
  timeout: '连接超时',
  unauthorized: '需要服务密码',
  incompatible_version: '版本不兼容',
  replaced: '端口已被其他进程应答',
  not_installed: '未找到 OpenCode CLI',
  directory_unavailable: '项目目录不可用',
  pid_mismatch: '应答进程与启动进程不符',
  readonly_agent: '只读 Agent 未通过验证',
  refused: '服务拒绝请求',
  protocol: '应答无法识别',
};
const stateText = (state: string): string => SERVER_STATE_TEXT[state] ?? `未知状态（${state}）`;

type ServerState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; value: OpenCodeServerStatus };

/**
 * The OpenCode panel of one project: the server the Workbench starts or attaches to, and the conversations its
 * sessions hold. Everything a task needs is on the page: start and stop the server, open a session, read the
 * conversation, answer what the agent asks to be allowed, and stop a run.
 */
export function OpenCodePanel({ project, open, onClose }: { project: RegisteredProject; open: boolean; onClose: () => void }) {
  const [server, setServer] = useState<ServerState>({ status: 'loading' });
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [serverActionError, setServerActionError] = useState('');
  const [sessions, setSessions] = useState<OpenCodeSessionView[]>([]);
  const [recorded, setRecorded] = useState<RecordedSession[]>([]);
  const [sessionsError, setSessionsError] = useState('');
  const [creating, setCreating] = useState(false);
  const [selected, setSelected] = useState<OpenCodeSessionView | null>(null);
  /** How many times the session list has been read, and after which read the selection was made. */
  const listVersion = useRef(0);
  const selectedAt = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const readServer = useCallback((signal: AbortSignal) => {
    setServer({ status: 'loading' });
    getOpenCodeServer(project.id, signal).then(value => {
      if (mounted.current && !signal.aborted) setServer({ status: 'ready', value });
    }).catch(error => {
      if (mounted.current && !signal.aborted) setServer({
        status: 'error', message: error instanceof ApiError ? error.message : '无法读取服务状态',
      });
    });
  }, [project.id]);

  const held = server.status === 'ready' && server.value.held;
  const record = server.status === 'ready' ? server.value.server : null;
  const readonlyReady = held && record?.state === 'running' && record.readonly_agent;

  const readSessions = useCallback((signal: AbortSignal) => {
    listOpenCodeSessions(project.id, signal).then(value => {
      if (mounted.current && !signal.aborted) {
        setSessions(value.sessions);
        setRecorded(value.recorded);
        setSessionsError('');
        listVersion.current += 1;
      }
    }).catch(error => {
      if (mounted.current && !signal.aborted && error instanceof ApiError && error.status !== 409) {
        setSessionsError(error.message);
      }
    });
  }, [project.id]);

  // The server and its sessions are read when the panel opens and after every action on them.
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    readServer(controller.signal);
    return () => controller.abort();
  }, [open, readServer]);
  useEffect(() => {
    if (!open || !readonlyReady) return;
    const controller = new AbortController();
    readSessions(controller.signal);
    return () => controller.abort();
  }, [open, readonlyReady, readSessions]);
  // The selected session follows the list: one that is gone from a list read after the selection is not kept.
  useEffect(() => {
    if (selected && listVersion.current > selectedAt.current && !sessions.some(session => session.id === selected.id)) {
      setSelected(null);
    }
  }, [sessions, selected]);

  const start = async (): Promise<void> => {
    if (starting) return;
    const controller = new AbortController();
    setStarting(true);
    setServerActionError('');
    try {
      const status = await startOpenCodeServer(project.id, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setServer({ status: 'ready', value: status });
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setServerActionError(error instanceof ApiError ? error.message : '启动失败，请重试');
      const refresh = new AbortController();
      readServer(refresh.signal);
    } finally {
      if (mounted.current) setStarting(false);
    }
  };
  const stop = async (): Promise<void> => {
    if (stopping) return;
    const controller = new AbortController();
    setStopping(true);
    setServerActionError('');
    try {
      await stopOpenCodeServer(project.id, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setSelected(null);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setServerActionError(error instanceof ApiError ? error.message : '停止失败，请重试');
    } finally {
      const refresh = new AbortController();
      readServer(refresh.signal);
      if (mounted.current) setStopping(false);
    }
  };
  const createSession = async (): Promise<void> => {
    if (creating || !readonlyReady) return;
    const controller = new AbortController();
    setCreating(true);
    setSessionsError('');
    try {
      const session = await createOpenCodeSession(project.id, '', controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      selectedAt.current = listVersion.current;
      setSelected(session);
      const refresh = new AbortController();
      readSessions(refresh.signal);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setSessionsError(error instanceof ApiError ? error.message : '新建会话失败，请重试');
    } finally {
      if (mounted.current) setCreating(false);
    }
  };

  /* ------------------------- REQ-51: the recorded-session delete ------------------------- */

  const [deletingSession, setDeletingSession] = useState<string | null>(null);

  // One recorded session row is forgotten. While this process holds the project's server the API refuses
  // with 409 `server_holds_session` — said in the page's words by the client's CLEANUP_REFUSALS mapping,
  // pointing at stopping the server first (the next sessions read would re-record the row). Not held, the
  // row leaves for good; the host keeps its own session, so the list here is re-read only when it can be.
  const deleteSessionAction = async (sessionId: string): Promise<void> => {
    if (deletingSession !== null) return;
    setDeletingSession(sessionId);
    try {
      await deleteOpencodeSession(project.id, sessionId);
      // The history card's rows are the last read's snapshot and no read can run while the server is down:
      // the forgotten row leaves the local list directly.
      setRecorded(rows => rows.filter(one => one.session_id !== sessionId));
      if (readonlyReady) {
        const refresh = new AbortController();
        readSessions(refresh.signal);
      }
    } catch (error) {
      if (!mounted.current) return;
      setSessionsError(error instanceof ApiError ? error.message : '会话删除失败，请重试');
    } finally {
      if (mounted.current) setDeletingSession(null);
    }
  };

  return <Drawer open={open} onClose={onClose} width={720} destroyOnClose
    title={`OpenCode 会话 — ${project.name}`} aria-label={`项目 ${project.name} 的 OpenCode 会话面板`}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="服务" extra={<Button size="small" aria-label="刷新服务状态"
          disabled={starting || stopping}
          onClick={() => readServer(new AbortController().signal)}>刷新状态</Button>}>
        {server.status === 'loading' && <Text aria-label="服务状态加载中">正在读取服务状态…</Text>}
        {server.status === 'error' && <Alert type="error" showIcon message="服务状态读取失败"
          description={<Space direction="vertical"><Text>{server.message}</Text>
            <Button size="small" onClick={() => readServer(new AbortController().signal)}>重试读取</Button></Space>} />}
        {server.status === 'ready' && !record && <Paragraph type="secondary">
          该项目还没有工作台管理的 OpenCode 服务。启动后会在项目目录里运行 <Text code>opencode serve</Text>，密码只在内存中。
        </Paragraph>}
        {record && <Space direction="vertical" size={2} style={{ width: '100%' }}>
          <Space size="small" wrap>
            <Tag color={record.state === 'running' ? 'green' : 'default'}>{stateText(record.state)}</Tag>
            <Tag>{record.kind === 'managed' ? '工作台启动' : '接入他人服务'}</Tag>
            {record.version && <Tag>OpenCode {record.version}</Tag>}
            {record.readonly_agent
              ? <Tag color="blue">只读 Agent 已验证</Tag>
              : <Tag color="orange">只读 Agent 未验证</Tag>}
            {held && <Tag color="cyan">本进程持有</Tag>}
          </Space>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {record.pid ? `进程 ${record.pid}` : '无进程记录'}
            {record.base_url ? ` · ${record.base_url}` : ''}
            {record.ended_at ? ` · 结束于 ${record.ended_at}` : ''}
          </Text>
        </Space>}
        {serverActionError && <Alert type="error" showIcon message="服务操作失败" description={serverActionError}
          style={{ marginTop: 12 }} />}
        <Space size="small" style={{ marginTop: 12 }}>
          <Button size="small" type="primary" aria-label="启动 OpenCode 服务" loading={starting}
            disabled={stopping || held || record?.state === 'running'} onClick={() => void start()}>
            启动服务
          </Button>
          <Button size="small" danger aria-label="停止 OpenCode 服务" loading={stopping}
            disabled={starting || !held} onClick={() => void stop()}>
            停止服务
          </Button>
        </Space>
      </Card>

      {readonlyReady && <Card size="small" title="会话"
          extra={<Button size="small" aria-label="新建只读会话" loading={creating} onClick={() => void createSession()}>
            新建会话
          </Button>}>
        {sessionsError && <Alert type="error" showIcon message="会话列表读取失败" description={sessionsError}
          style={{ marginBottom: 12 }} />}
        {sessions.length === 0
          ? <Empty description="尚无会话" aria-label="尚无会话" />
          : <Space direction="vertical" style={{ width: '100%' }}>
              {sessions.map(session => <Space key={session.id} style={{ width: '100%' }} size={8}>
                <Button block style={{ textAlign: 'left', flex: 1 }}
                  aria-label={`打开会话 ${session.title || session.id}`}
                  type={selected?.id === session.id ? 'primary' : 'default'}
                  onClick={() => {
                    selectedAt.current = listVersion.current;
                    setSelected(session);
                  }}>
                  {session.title || session.id}
                  <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
                    {session.agent ?? '默认 Agent'}
                  </Text>
                </Button>
                {/* REQ-51: 会话行删除入口；持有服务时 API 以 server_holds_session 拒绝，
                    文案引导先停止服务（删行会被下一次会话读取复活）。 */}
                <ConfirmAction size="small" danger label="删除" okText="确认删除"
                  title={`确认删除会话记录 ${session.title || session.id}？`}
                  description="删除工作台对会话的记录行；服务持有中会被拒绝，请先停止服务。宿主侧会话不受影响。"
                  ariaLabel={`删除会话记录 ${session.title || session.id}`}
                  loading={deletingSession === session.id} disabled={deletingSession !== null}
                  onConfirm={() => void deleteSessionAction(session.id)} />
              </Space>)}
            </Space>}
        {selected && <Conversation project={project} session={selected} />}
      </Card>}

      {!readonlyReady && record === null && recorded.length > 0 && <Card size="small" title="历史会话（服务未运行）">
        {recorded.map(one => <Paragraph key={one.session_id} style={{ marginBottom: 4 }}>
          <Text>{one.title || one.session_id}</Text>
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
            {one.on_server ? '' : '服务中已不存在 · '}最后见到 {one.last_seen_at}
          </Text>
          {/* REQ-51: 历史会话行删除入口；服务未持有时删除直接生效。 */}
          <span style={{ marginLeft: 8 }}>
            <ConfirmAction size="small" danger label="删除" okText="确认删除"
              title={`确认删除会话记录 ${one.title || one.session_id}？`}
              description="删除工作台对会话的记录行；宿主侧会话不受影响，删除后不可恢复。"
              ariaLabel={`删除会话记录 ${one.title || one.session_id}`}
              loading={deletingSession === one.session_id} disabled={deletingSession !== null}
              onConfirm={() => void deleteSessionAction(one.session_id)} />
          </span>
        </Paragraph>)}
      </Card>}
    </Space>
  </Drawer>;
}

/**
 * What the conversation shows. A re-read keeps the last content: a conversation that blanks itself, and loses the
 * task typed into it, because one read failed or is slow is worse than one stale line for a moment.
 */
type ConversationState =
  | { status: 'loading' }
  | { status: 'ready'; messages: OpenCodeMessageView[]; permissions: OpenCodePermissionView[]; refreshFailed: string };

/** One conversation of one session: the messages, what the agent asks to be allowed, and the run in progress. */
function Conversation({ project, session }: { project: RegisteredProject; session: OpenCodeSessionView }) {
  const [state, setState] = useState<ConversationState>({ status: 'loading' });
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [aborting, setAborting] = useState(false);
  const [replying, setReplying] = useState('');
  const [actionError, setActionError] = useState('');
  const [streamNote, setStreamNote] = useState('');
  const mounted = useRef(true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const refresh = useCallback((signal: AbortSignal) => {
    Promise.all([
      getOpenCodeMessages(project.id, session.id, signal),
      getOpenCodePermissions(project.id, session.id, signal),
    ]).then(([messages, permissions]) => {
      if (mounted.current && !signal.aborted) {
        setState({ status: 'ready', messages, permissions, refreshFailed: '' });
      }
    }).catch(error => {
      if (mounted.current && !signal.aborted) {
        // What was read stays on the page, said to be stale, with the input and its draft where they were.
        const message = error instanceof ApiError ? error.message : '无法读取会话内容';
        setState(current => current.status === 'ready'
          ? { ...current, refreshFailed: message }
          : { status: 'ready', messages: [], permissions: [], refreshFailed: message });
      }
    });
  }, [project.id, session.id]);

  useEffect(() => {
    const controller = new AbortController();
    // Only the first read of the conversation is a loading state; every later one keeps what is there.
    refresh(controller.signal);
    return () => controller.abort();
  }, [refresh, revision]);

  // The events of this session alone. They say when to read again; the deltas themselves are not shown.
  useEffect(() => {
    const controller = new AbortController();
    setStreamNote('');
    let queued = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readAgain = () => {
      // One read for a burst of events, not one per event.
      queued += 1;
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        if (queued > 0 && !controller.signal.aborted) setRevision(value => value + 1);
        queued = 0;
      }, 150);
    };
    streamSessionEvents(project.id, session.id, event => {
      const type = String(event.type ?? '');
      if (/^session\.execution\.(succeeded|failed|interrupted)/.test(type)) readAgain();
      if (type === 'permission.asked' || type === 'permission.replied') readAgain();
      if (type === 'session.inbox.delivered') readAgain();
    }, controller.signal).catch(() => {
      if (!controller.signal.aborted && mounted.current) setStreamNote('事件流已断开，对话不再自动更新，可手动刷新。');
    });
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [project.id, session.id]);

  const send = async (): Promise<void> => {
    if (sending) return;
    const controller = new AbortController();
    setSending(true);
    setActionError('');
    try {
      await sendOpenCodePrompt(project.id, session.id, draft, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setDraft('');
      setRevision(value => value + 1);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setActionError(error instanceof ApiError ? error.message : '发送失败，请重试');
    } finally {
      if (mounted.current) setSending(false);
    }
  };
  const abort = async (): Promise<void> => {
    if (aborting) return;
    const controller = new AbortController();
    setAborting(true);
    setActionError('');
    try {
      await abortOpenCodeSession(project.id, session.id, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setRevision(value => value + 1);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setActionError(error instanceof ApiError ? error.message : '中止失败，请重试');
    } finally {
      if (mounted.current) setAborting(false);
    }
  };
  const reply = async (requestID: string, decision: 'allow' | 'reject'): Promise<void> => {
    if (replying) return;
    const controller = new AbortController();
    setReplying(requestID);
    setActionError('');
    try {
      await replyOpenCodePermission(project.id, session.id, requestID, decision, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setRevision(value => value + 1);
    } catch (error) {
      if (!mounted.current || controller.signal.aborted) return;
      setActionError(error instanceof ApiError ? error.message : '回答权限询问失败，请重试');
    } finally {
      if (mounted.current) setReplying('');
    }
  };

  return <div style={{ marginTop: 16 }} aria-label={`会话 ${session.id} 的对话`}>
    <Divider plain>对话（只读 Agent：{session.agent ?? '未切换'}）</Divider>
    {streamNote && <Alert type="warning" showIcon message={streamNote} style={{ marginBottom: 8 }} />}
    {state.status === 'loading' && <Text aria-label="会话内容加载中">正在读取对话…</Text>}
    {state.status === 'ready' && <>
      {state.refreshFailed && <Alert type="warning" showIcon message="对话内容刷新失败"
        description={<Space direction="vertical"><Text>{state.refreshFailed}</Text>
          <Button size="small" onClick={() => setRevision(value => value + 1)}>重试读取</Button></Space>}
        style={{ marginBottom: 8 }} />}
      {state.permissions.length > 0 && <Card size="small" style={{ marginBottom: 12 }}
        title="Agent 请求许可" aria-label="等待回答的权限请求">
        {state.permissions.map(permission => <Paragraph key={permission.id} style={{ marginBottom: 8 }}>
          <Text>Agent 想执行 <Text code>{permission.action}</Text></Text>
          {permission.resources.length > 0 && <Text type="secondary">（{permission.resources.join('、')}）</Text>}
          <Space size="small" style={{ marginLeft: 12 }}>
            <Button size="small" aria-label={`允许 ${permission.action}`} loading={replying === permission.id}
              onClick={() => void reply(permission.id, 'allow')}>允许</Button>
            <Button size="small" danger aria-label={`拒绝 ${permission.action}`} loading={replying === permission.id}
              onClick={() => void reply(permission.id, 'reject')}>拒绝</Button>
          </Space>
        </Paragraph>)}
      </Card>}
      {state.messages.length === 0 && !state.refreshFailed
        ? <Empty description="对话为空" aria-label="对话为空" />
        : <div style={{ maxHeight: 320, overflowY: 'auto', padding: '0 4px' }} aria-label="会话消息列表">
            {state.messages.map(message => <MessageRow key={message.id} message={message} />)}
          </div>}
      {actionError && <Alert type="error" showIcon message="会话操作失败" description={actionError}
        style={{ marginTop: 8 }} />}
      <Space.Compact style={{ width: '100%', marginTop: 12 }}>
        <Input.TextArea value={draft} onChange={event => setDraft(event.target.value)}
          placeholder="给只读 Agent 的任务，例如：这个仓库里有哪些模块？"
          aria-label="任务输入" autoSize={{ minRows: 1, maxRows: 4 }} maxLength={20_000} disabled={sending} />
        <Button type="primary" aria-label="发送任务给只读 Agent" loading={sending}
          disabled={!draft.trim()} onClick={() => void send()}>发送任务</Button>
        <Button aria-label="中止运行" loading={aborting} onClick={() => void abort()}>中止运行</Button>
      </Space.Compact>
    </>}
  </div>;
}

/** One entry of the conversation, in the shape the server stores it. */
function MessageRow({ message }: { message: OpenCodeMessageView }) {
  if (message.type === 'user') {
    return <Paragraph style={{ marginBottom: 8 }} aria-label={`用户消息 ${message.text.slice(0, 40)}`}>
      <Text strong>我：</Text><Text>{message.text}</Text>
    </Paragraph>;
  }
  if (message.type === 'assistant') {
    return <Paragraph style={{ marginBottom: 8, paddingLeft: 8, borderLeft: '2px solid #d9d9d9' }}
      aria-label={`Agent 消息 ${message.text.slice(0, 40)}`}>
      <Space size="small" wrap style={{ marginBottom: 2 }}>
        <Text strong>Agent（{message.agent ?? '未知'}）</Text>
        {message.model && <Tag style={{ fontSize: 11 }}>{message.model}</Tag>}
        {message.changed && <Tag color="red" style={{ fontSize: 11 }}>有文件改动</Tag>}
      </Space>
      {message.parts.filter(part => part.type === 'reasoning').map((part, index) =>
        <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 2 }} key={`r${index}`}>
          思考：{part.type === 'reasoning' ? part.text : ''}
        </Paragraph>)}
      {message.parts.filter(part => part.type === 'tool').map((part, index) =>
        <Paragraph style={{ fontSize: 12, marginBottom: 2 }} key={`t${index}`}>
          工具 <Text code>{part.type === 'tool' ? part.name : ''}</Text>
          <Text type={part.type === 'tool' && part.error ? 'danger' : 'secondary'}>
            {part.type === 'tool' ? ` · ${part.status}${part.error ? ` · ${part.error}` : ''}` : ''}
          </Text>
        </Paragraph>)}
      {message.text && <Paragraph style={{ marginBottom: 2, whiteSpace: 'pre-wrap' }}>{message.text}</Paragraph>}
      {message.error && <Text type="danger">{message.error}</Text>}
    </Paragraph>;
  }
  if (message.type === 'idle') {
    return <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }} aria-label={`运行结束 ${message.outcome ?? ''}`}>
      —— 运行结束：{message.outcome ?? '未知'} ——
    </Paragraph>;
  }
  if (message.type === 'agent-switched') {
    return <Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 8 }} aria-label={`切换 Agent ${message.agent ?? ''}`}>
      —— 已切换 Agent：{message.agent ?? '未知'} ——
    </Paragraph>;
  }
  return <Paragraph type="secondary" style={{ fontSize: 12 }} aria-label={`其他消息 ${message.type}`}>
    （{message.type}）
  </Paragraph>;
}
