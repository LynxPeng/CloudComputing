import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Button, Modal, Popconfirm } from 'antd';
import { PlusOutlined, ReloadOutlined, SearchOutlined } from '@ant-design/icons';
import { api, post } from '@/shared/api/client';
import { formatBytes, formatDateTime, type Recipe } from '@/shared/domain/types';
import type { Source } from '@/shared/api/gallery';
import { uploadFile, uploads, type Upload } from '@/shared/api/chunkUpload';
import type { Progress } from '@/shared/api/chunkUpload';
import { UploadMeter as Meter } from '@/shared/ui/UploadMeter';
import { SelectField } from '@/shared/ui/SelectField';
import './admin.css';

type Entry = {
  id: string; version: number; name: string; description: string; published: boolean; updated_at: string;
} & ({kind:'architecture'; payload:Recipe} | {kind:'dataset'; payload:Source['metadata']});
type Catalog = {items:Entry[]; engines: Record<string,string>; hdfs:boolean; uploads?:Upload[]};
type Draft = { kind:Entry['kind']; item?: Entry; session?:Upload };
type Change = { id:string; version:number; published:boolean };
const path = '/admin/gallery';
const sizes = [
  ['n_layer','层数',1,24], ['n_embd','隐藏维度',32,1024], ['n_head','注意力头数',1,16],
  ['n_positions','上下文长度',16,4096], ['vocab_size','词表大小',260,65536],
] as const;

function Editor({draft,catalog,close,done}: {
  draft:Draft; catalog:Catalog; close:()=>void; done:(result:Change)=>Promise<void>;
}) {
  const {item,kind} = draft;
  const model = kind === 'architecture';
  const initial = item?.kind === 'architecture' ? item.payload :
    {engine:'gpt2',n_layer:2,n_embd:128,n_head:4,n_positions:256,vocab_size:2048};
  const source = item?.kind === 'dataset' ? item.payload : null;
  const [engine,setEngine] = useState<string>(initial.engine);
  const [session,remember] = useState(draft.session);
  const [progress,report] = useState<Progress>();
  const [paused,pause] = useState(false);
  const control = useRef<AbortController | null>(null);
  useEffect(() => () => control.current?.abort(),[]);
  const resume = draft.session?.draft;
  const complete = session && session.uploaded === session.size;
  const save = useMutation({
    mutationFn: async (form:FormData) => {
      const common = {kind, name:String(form.get('name')).trim(), description:String(form.get('description')).trim(),
        id:item?.id,version:item?.version};
      if (model) {
        const recipe = {engine:form.get('engine'),
          ...Object.fromEntries(sizes.map(([key]) => [key, Number(form.get(key))]))};
        return api<Change>(path,post({...common,recipe}));
      }
      const file = form.get('file');
      const data = {...common,category:form.get('category'),language:form.get('language')};
      const selected = file instanceof File && file.name ? file : undefined;
      if (selected || session) {
        pause(false);
        const controller = new AbortController();
        control.current = controller;
        const upload_id = await uploadFile(selected,data,session,controller.signal,remember,report);
        control.current = null;
        return api<Change>(path,post({...data,upload_id}));
      }
      return api<Change>(path,post(data));
    },
    onSuccess: done,
  });
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!save.isPending) save.mutate(new FormData(event.currentTarget));
  }
  return <Modal open title={(item ? '编辑' : '添加') + (model ? '模型架构' : '原始数据集')} width={660}
    onCancel={close} closable={!save.isPending} maskClosable={false} keyboard={!save.isPending} footer={null}>
    <form className="gallery-editor" onSubmit={submit}>
      <fieldset disabled={save.isPending}>
      <label className="form-field"><span>名称</span>
        <input name="name" required maxLength={100} defaultValue={resume?.name ?? item?.name} />
      </label>
      <label className="form-field"><span>说明</span>
        <textarea name="description" required rows={2} maxLength={500} defaultValue={resume?.description ?? item?.description} />
      </label>
      {model ? <>
        <div className="gallery-inputs">
          <input type="hidden" name="engine" value={engine} />
          <label className="form-field"><span>架构实现</span>
            <SelectField value={engine} onChange={setEngine}>
              {Object.entries(catalog.engines).map(([key,value]) =>
                <option key={key} value={key}>{value}{key === 'bert' && ' · 因果解码'}{key === 'bert_mlm' && ' · 双向掩码'}</option>)}
            </SelectField>
          </label>
          {sizes.map(([key,label,min,max]) => <label key={key} className="form-field"><span>{label}</span>
            <input type="number" name={key} min={key === 'vocab_size' && engine === 'bert_mlm' ? 263 : min}
              max={max} required defaultValue={initial[key]} />
          </label>)}
        </div>
        <p>隐藏维度须能被注意力头数整除。Llama 和 Qwen2 的每头维度还须为偶数。用户可在训练前调整这些默认值。</p>
      </> : <>
        <div className="gallery-inputs">
          <label className="form-field"><span>语言</span>
            <input required maxLength={32} name="language" defaultValue={resume?.language ?? source?.language} placeholder="例如：中文" />
          </label>
          <label className="form-field"><span>分类</span>
            <input required maxLength={48} name="category" defaultValue={resume?.category ?? source?.category} placeholder="例如：指令问答" />
          </label>
        </div>
        {source && <p>当前文件 · {source.rows.toLocaleString()} 条 · {formatBytes(source.bytes)} · {source.fields.join('、')}</p>}
        {!complete && <label className="form-field"><span>{draft.session ? '重新选择原文件' : item ? '替换文件（留空保留当前版本）' : '原始数据文件'}</span>
          <input type="file" name="file" accept=".jsonl,.ndjson" required={!item || !!session} disabled={!catalog.hdfs} />
        </label>}
        {session && <p>{session.filename} · HDFS 已确认 {formatBytes(session.uploaded)} / {formatBytes(session.size)}</p>}
        {resume && item && resume.version !== item.version &&
          <div className="alert alert-warn">条目已更新到版本 {item.version}。请核对表单，保存将覆盖当前版本。</div>}
        {!session && <p>{catalog.hdfs ? 'UTF-8 JSONL，每行一个对象，字段一致。单文件最大 1 TiB，按 4 MiB 分片，刷新后可在数据广场续传。' :
          'HDFS 未启用，暂时不能上传或替换文件。'}</p>}
      </>}
      </fieldset>
      {item?.published && <div className="alert alert-warn">该条目已上架。保存后新内容立即可见，已登记的版本和已提交的任务保持不变。</div>}
      {save.isPending && progress && <Meter {...progress}/>}
      {!save.isPending && session && <Meter label={paused ? '已暂停' : '已确认分片'} bytes={session.uploaded} total={session.size}/>}
      {save.error && !paused && <div className="alert alert-danger" role="alert">{save.error.message}</div>}
      <div className="gallery-controls">
        {save.isPending && progress && progress.label !== '正在保存目录' ?
          <Button onClick={() => {pause(true);control.current?.abort();}}>{complete ? '稍后查看' : '暂停上传'}</Button>
          : <Button disabled={save.isPending} onClick={close}>{session ? '关闭' : '取消'}</Button>}
        <Button htmlType="submit" type="primary" loading={save.isPending}
          disabled={session?.state === 'invalid' || (!model && !item && !catalog.hdfs)}>
          {session && !complete ? '继续上传' : item ? '保存修改' : '保存草稿'}
        </Button>
      </div>
    </form>
  </Modal>;
}

export default function GalleryAdmin() {
  const client = useQueryClient();
  const [kind,setKind] = useState<Entry['kind']>('architecture');
  const [filter,setFilter] = useState('all');
  const [search,setSearch] = useState('');
  const [draft,edit] = useState<Draft>();
  const [target,confirm] = useState<Entry>();
  const [notice,notify] = useState('');
  const catalog = useQuery({queryKey:['admin','gallery'], queryFn:({signal}) => api<Catalog>(path,{signal})});
  async function updated(result:Change) {
    await Promise.all([['admin','gallery'],['gallery']].map(queryKey => client.invalidateQueries({queryKey})));
    edit(undefined);
    confirm(undefined);
    setFilter('all');
    setSearch('');
    notify(result.version === 1 ? '草稿已保存，上架后用户可见。' : result.published ? '已更新，上架内容已生效。' : '已保存，当前未上架。');
  }
  const change = useMutation({
    mutationFn: (item:Entry) => api<Change>(path+'/'+item.id+'/publication',post({version:item.version,published:!item.published})),
    onSuccess:updated,
  });
  const discard = useMutation({
    mutationFn:(id:string) => api(uploads+'/'+id,{method:'DELETE'}),
    onSuccess:() => catalog.refetch(),
  });
  const model = kind === 'architecture';
  const items = catalog.data?.items.filter(i => i.kind === kind) ?? [];
  const list = items.filter(i => (filter === 'all' || i.published === (filter === 'published')) &&
    (i.name+' '+i.description).toLowerCase().includes(search.trim().toLowerCase()));
  function switchTab(next:Entry['kind']) {
    setKind(next); setFilter('all'); setSearch(''); notify('');
  }
  return <main className="overview-page gallery-admin">
    <header className="page-heading">
      <h1>广场管理</h1>
      <div className="gallery-controls">
        <Button icon={<ReloadOutlined/>} aria-label="刷新目录" loading={catalog.isFetching} onClick={() => void catalog.refetch()} />
        <Button type="primary" icon={<PlusOutlined/>} disabled={!catalog.data || (!model && !catalog.data.hdfs)}
          onClick={() => {notify(''); edit({kind});}}>添加{model ? '模型架构' : '原始数据集'}</Button>
      </div>
    </header>
    <nav className="section-tabs" aria-label="管理范围">
      <button className={model ? 'active' : ''} aria-pressed={model} onClick={() => switchTab('architecture')}>模型广场</button>
      <button className={!model ? 'active' : ''} aria-pressed={!model} onClick={() => switchTab('dataset')}>数据广场</button>
    </nav>
    {catalog.isError && <div role="alert" className="alert alert-danger">读取目录失败，请刷新。</div>}
    {notice && <div role="status" className="gallery-notice">{notice}</div>}
    {catalog.data && <>
      {!model && !catalog.data.hdfs && <div className="alert alert-warn">HDFS 未启用，上传功能暂不可用。</div>}
      {!model && catalog.data.uploads?.map(u => {
        const processing = u.state === 'merging' || u.state === 'verifying';
        const labels = {uploading:'已确认分片',merging:'合并分片',verifying:'校验文件',invalid:'文件无效',
          failed:'处理失败',ready:'待保存',saved:'已保存'};
        return <section key={u.id} className="gallery-pending">
          <div><strong>{u.draft.name}</strong><p>{u.filename}</p>{u.error && <p role="alert">{u.error}</p>}</div>
          <Meter label={labels[u.state]} bytes={processing ? u.verified : u.uploaded} total={u.size}/>
          <div className="gallery-controls">
            <Popconfirm title="放弃上传并清理已传分片？" okText="放弃上传" cancelText="保留" onConfirm={() => discard.mutate(u.id)}>
              <Button danger type="text">放弃</Button>
            </Popconfirm>
            <Button disabled={!catalog.data?.hdfs || u.state === 'invalid'} onClick={() => edit({kind,session:u,
              item:items.find(i => i.id === u.draft.id)})}>{u.uploaded < u.size ? '继续上传' : '继续处理'}</Button>
          </div>
        </section>;
      })}
      {!model && discard.error && <div role="alert">{discard.error.message}</div>}
      <section className="gallery-stock">
        <div className="gallery-toolbar">
          <strong>已上架 {items.filter(i => i.published).length} / {items.length}</strong>
          <div className="gallery-controls">
            <label><SearchOutlined /><input type="search" aria-label="搜索广场条目" placeholder="搜索名称或说明" value={search}
              onChange={e => setSearch(e.target.value)} /></label>
            <SelectField value={filter} aria-label="上架状态" className="gallery-filter-select" onChange={setFilter}>
              <option value="all">全部状态</option><option value="published">已上架</option><option value="hidden">未上架</option>
            </SelectField>
          </div>
        </div>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>{model ? '模型架构' : '原始数据集'}</th><th>{model ? '实现与默认参数' : '记录与存储'}</th>
            <th>状态</th><th>最近更新</th><th>操作</th></tr></thead>
          <tbody>{list.map(i => <tr key={i.id}>
            <td><strong>{i.name}</strong><small>{i.description}</small></td>
            <td>{i.kind === 'architecture' ? <>
              {catalog.data.engines[i.payload.engine]}
              <small>{i.payload.n_layer} 层 · {i.payload.n_head} 头 · {i.payload.n_embd} 维 · 上下文 {i.payload.n_positions}</small>
            </> : <>
              {i.payload.rows.toLocaleString()} 条 · {formatBytes(i.payload.bytes)}
              <small>{i.payload.storage === 'hdfs' ? 'HDFS' : '内置语料'} · {i.payload.language} · {i.payload.category}</small>
              <small title={i.payload.sha256}>{i.payload.sha256.slice(0,12)}</small>
            </>}</td>
            <td><span className={'pill pill-'+(i.published?'success':'neutral')}>{i.published?'已上架':'未上架'}</span></td>
            <td>{formatDateTime(i.updated_at)}<small>版本 {i.version}</small></td>
            <td><div className="gallery-controls">
              <button className="btn-link" onClick={() => {notify('');edit({kind,item:i});}}>编辑</button>
              <button className="btn-link" onClick={() => {change.reset();notify('');confirm(i);}}>{i.published?'下架':'上架'}</button>
            </div></td>
          </tr>)}</tbody>
        </table></div>
        {!list.length && <div className="empty-card">没有匹配的条目</div>}
      </section>
      {draft && <Editor draft={draft} catalog={catalog.data} close={() => {edit(undefined);void catalog.refetch();}} done={updated} />}
      {target && <Modal open title={(target.published?'下架':'上架')+'「'+target.name+'」'}
        okText={target.published?'确认下架':'确认上架'} cancelText="取消" confirmLoading={change.isPending}
        okButtonProps={{danger:target.published}} onCancel={() => confirm(undefined)} onOk={() => change.mutate(target)}>
        <p>{target.published ? '用户将无法在广场选用该条目。已有个人版本和已提交的任务将保留。' :
          '上架后，所有登录用户都能查看并使用该条目。'}</p>
        {change.error && <div role="alert" className="alert alert-danger">{change.error.message}</div>}
      </Modal>}
    </>}
    {catalog.isLoading && <p role="status">正在加载目录…</p>}
  </main>;
}
