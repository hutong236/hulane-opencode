import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Button, Card, Drawer, Empty, Input, Space, Tag, Typography } from 'antd';
import {
  addProjectInterface, ApiError, getProjectInterfaces, getProjectTags, getProjects, putProjectTags,
  removeProjectInterface,
  type ProjectInterfaceView, type ProjectTags,
} from '../api/client';
import type { RegisteredProject } from '../api/client';

const { Text, Paragraph } = Typography;

type SignalsState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; tags: ProjectTags; interfaces: ProjectInterfaceView[] };

/** The signals the impact rules read for one project: its tags and the API paths it serves. */
export function ProjectSignalsPanel({ project, open, onClose }: { project: RegisteredProject; open: boolean; onClose: () => void }) {
  const [state, setState] = useState<SignalsState>({ status: 'loading' });
  const [newTag, setNewTag] = useState('');
  const [newTagKind, setNewTagKind] = useState<'capability' | 'dependency'>('capability');
  const [tagError, setTagError] = useState('');
  const [savingTags, setSavingTags] = useState(false);
  const [path, setPath] = useState('');
  const [description, setDescription] = useState('');
  const [interfaceError, setInterfaceError] = useState('');
  const [adding, setAdding] = useState(false);
  const mounted = useRef(true);

  const read = useCallback((signal: AbortSignal) => {
    Promise.all([getProjectTags(project.id, signal), getProjectInterfaces(project.id, signal)]).then(([tags, interfaces]) => {
      if (mounted.current && !signal.aborted) setState({ status: 'ready', tags, interfaces });
    }).catch(error => {
      if (mounted.current && !signal.aborted) setState({
        status: 'error', message: error instanceof ApiError ? error.message : '无法读取影响信号',
      });
    });
    // The revision the tags were loaded with is read from the project itself on save.
  }, [project.id]);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setState({ status: 'loading' });
    read(controller.signal);
    return () => controller.abort();
  }, [open, read]);

  // The tags PUT needs the project's current revision, which the tags route does not carry. The project read is
  // part of the save, not of the panel: the save reloads the project, replaces the tags, and reports conflicts.
  const saveTags = async (next: ProjectTags): Promise<void> => {
    if (savingTags) return;
    setSavingTags(true);
    setTagError('');
    try {
      const current = await getProjects();
      const row = current.find(item => item.id === project.id);
      if (row === undefined) throw new ApiError('项目不存在', 404);
      const saved = await putProjectTags(project.id, { ...next, expectedRevision: row.revision });
      if (mounted.current) setState(current0 => current0.status === 'ready' ? { ...current0, tags: saved } : current0);
    } catch (error) {
      if (mounted.current) {
        setTagError(error instanceof ApiError ? error.message : '保存标签失败，请重试');
      }
    } finally {
      if (mounted.current) setSavingTags(false);
    }
  };

  const addTag = async (): Promise<void> => {
    if (state.status !== 'ready' || !newTag.trim()) return;
    const token = newTag.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9._/-]{0,63}$/.test(token)) {
      setTagError('标签是 1–64 位小写字母、数字、点、下划线、斜杠或连字符');
      return;
    }
    const next: ProjectTags = {
      capability: newTagKind === 'capability' ? [...state.tags.capability, token] : state.tags.capability,
      dependency: newTagKind === 'dependency' ? [...state.tags.dependency, token] : state.tags.dependency,
    };
    setNewTag('');
    await saveTags(next);
  };
  const removeTag = async (kind: 'capability' | 'dependency', token: string): Promise<void> => {
    if (state.status !== 'ready') return;
    await saveTags({
      capability: kind === 'capability' ? state.tags.capability.filter(item => item !== token) : state.tags.capability,
      dependency: kind === 'dependency' ? state.tags.dependency.filter(item => item !== token) : state.tags.dependency,
    });
  };
  const addInterface = async (): Promise<void> => {
    if (adding || !path.trim()) return;
    const controller = new AbortController();
    setAdding(true);
    setInterfaceError('');
    try {
      const created = await addProjectInterface(project.id, { path: path.trim(), description: description.trim() || undefined });
      if (!mounted.current || controller.signal.aborted) return;
      setPath('');
      setDescription('');
      if (mounted.current && state.status === 'ready') {
        setState({ ...state, interfaces: [...state.interfaces, created].sort((a, b) => a.path.localeCompare(b.path)) });
      }
    } catch (error) {
      if (mounted.current) setInterfaceError(error instanceof ApiError ? error.message : '添加接口路径失败，请重试');
    } finally {
      if (mounted.current) setAdding(false);
    }
  };
  const removeInterface = async (interfaceId: string): Promise<void> => {
    try {
      await removeProjectInterface(project.id, interfaceId);
      if (mounted.current && state.status === 'ready') {
        setState({ ...state, interfaces: state.interfaces.filter(row => row.id !== interfaceId) });
      }
    } catch (error) {
      if (mounted.current) setInterfaceError(error instanceof ApiError ? error.message : '删除失败，请重试');
    }
  };

  return <Drawer open={open} onClose={onClose} width={560} destroyOnClose
    title={`影响信号 — ${project.name}`} aria-label={`项目 ${project.name} 的影响信号`}>
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Card size="small" title="能力与服务依赖标签">
        {state.status === 'loading' && <Text aria-label="影响信号加载中">正在读取…</Text>}
        {state.status === 'error' && <Alert type="error" showIcon message="影响信号读取失败" description={state.message} />}
        {state.status === 'ready' && <>
          <Space direction="vertical" size={4} style={{ width: '100%' }}>
            <Text type="secondary">能力（capability）</Text>
            <Space size="small" wrap aria-label="能力标签列表">
              {state.tags.capability.length === 0 && <Text type="secondary">无</Text>}
              {state.tags.capability.map(tag => <Tag key={tag} closable onClose={(e) => { e.preventDefault(); void removeTag('capability', tag); }}
                aria-label={`移除能力标签 ${tag}`}>{tag}</Tag>)}
            </Space>
            <Text type="secondary">服务依赖（dependency）</Text>
            <Space size="small" wrap aria-label="服务依赖标签列表">
              {state.tags.dependency.length === 0 && <Text type="secondary">无</Text>}
              {state.tags.dependency.map(tag => <Tag key={tag} closable onClose={(e) => { e.preventDefault(); void removeTag('dependency', tag); }}
                aria-label={`移除服务依赖标签 ${tag}`}>{tag}</Tag>)}
            </Space>
          </Space>
          <Space.Compact style={{ width: '100%', marginTop: 12 }} aria-label="添加标签">
            <Input value={newTag} onChange={event => { setNewTag(event.target.value); setTagError(''); }}
              placeholder="例如 mysql 或 asset-model" aria-label="新标签" maxLength={64}
              disabled={savingTags} onPressEnter={() => void addTag()} />
            <Button aria-label="标签种类" onClick={() => setNewTagKind(kind => kind === 'capability' ? 'dependency' : 'capability')}>
              {newTagKind === 'capability' ? '能力' : '依赖'}
            </Button>
            <Button type="primary" aria-label="添加标签" loading={savingTags} disabled={!newTag.trim()}
              onClick={() => void addTag()}>添加标签</Button>
          </Space.Compact>
          {tagError && <Alert type="error" showIcon message={tagError} style={{ marginTop: 8 }} />}
        </>}
      </Card>

      <Card size="small" title="接口路径">
        {state.status === 'ready' && <>
          {state.interfaces.length === 0 && <Empty description="尚无接口路径" aria-label="尚无接口路径" />}
          {state.interfaces.map(row => <Paragraph key={row.id} style={{ marginBottom: 6 }} aria-label={`接口 ${row.path}`}>
            <Text code>{row.path}</Text>
            {row.description && <Text type="secondary" style={{ marginLeft: 8 }}>{row.description}</Text>}
            <Button size="small" danger type="text" style={{ marginLeft: 8 }} aria-label={`移除接口 ${row.path}`}
              onClick={() => void removeInterface(row.id)}>移除</Button>
          </Paragraph>)}
          <Space.Compact style={{ width: '100%', marginTop: 8 }} aria-label="添加接口路径">
            <Input value={path} onChange={event => { setPath(event.target.value); setInterfaceError(''); }}
              placeholder="/api/assets/*" aria-label="接口路径" maxLength={200} disabled={adding} />
            <Input value={description} onChange={event => setDescription(event.target.value)}
              placeholder="说明（可选）" aria-label="接口说明" maxLength={500} disabled={adding} />
            <Button type="primary" aria-label="添加接口路径" loading={adding} disabled={!path.trim()}
              onClick={() => void addInterface()}>添加</Button>
          </Space.Compact>
          {interfaceError && <Alert type="error" showIcon message={interfaceError} style={{ marginTop: 8 }} />}
        </>}
      </Card>
    </Space>
  </Drawer>;
}
