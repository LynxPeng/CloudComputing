import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRightOutlined, CheckCircleFilled, DatabaseOutlined, FileTextOutlined } from '@ant-design/icons';
import { api } from '@/shared/api/client';
import { useOfficialExamples } from '@/shared/api/examplesApi';
import { useGallery, type Source } from '@/shared/api/gallery';
import { fetchAllPages } from '@/shared/api/pagination';
import { formatBytes, type LaunchPreset, type AssetVersion } from '@/shared/domain/types';
import { SelectField } from '@/shared/ui/SelectField';
import './gallery.css';

const traits = {
  gpt2: ['学习式位置嵌入', 'LayerNorm', 'GELU'],
  bert: ['位置与类型嵌入', 'LayerNorm', 'GELU'],
  bert_mlm: ['位置与类型嵌入', 'LayerNorm', 'GELU'],
  llama: ['RoPE 旋转位置编码', 'RMSNorm', 'SwiGLU'],
  qwen2: ['RoPE 旋转位置编码', 'RMSNorm', 'SwiGLU'],
};

export default function Gallery({ models, onLaunch }: { models: boolean; onLaunch: (preset: LaunchPreset) => void }) {
  const client = useQueryClient();
  const gallery = useGallery();
  const examples = useOfficialExamples(!models);
  const datasets = useQuery({
    queryKey: ['assets', 'gallery', 'prepared'], enabled: models,
    queryFn: ({signal}) => fetchAllPages<AssetVersion>('/asset-versions?format=prepared_dataset', signal),
  });
  const [selected, select] = useState('');
  const [sample, setSample] = useState(0);
  const [input, setInput] = useState('');
  const useRaw = useMutation({
    mutationFn: async (source: Source) => {
      const version = await api<{id: string}>('/gallery/' + encodeURIComponent(source.id) +
        '/use?revision=' + encodeURIComponent(source.revision), { method: 'POST' });
      await Promise.all(['assets', 'launcher', 'overview'].map(key => client.invalidateQueries({queryKey:[key]})));
      return version.id;
    },
    onSuccess: (id, source) => {
      if (models) onLaunch({ mode: 'pipeline', architecture: model, inputs: {source:id}, sourceFields:source.metadata.fields });
      else onLaunch({mode: 'task', stage:'prepare-data', inputs:{source:id}, sourceFields:source.metadata.fields});
    },
  });
  if (gallery.isError) return <main className="overview-page"><div role="alert">无法读取广场资源。
    <button className="btn-link" onClick={() => void gallery.refetch()}>重新加载</button></div></main>;
  if (!gallery.data) {
    return (
      <main className="overview-page gallery" role="status" aria-label="正在加载广场资源">
        <header>
          <div className="tc-skel tc-skel-title" />
          <div className="tc-skel tc-skel-line short" style={{ marginTop: 10 }} />
        </header>
        {models ? (
          <div className="architecture-list">
            <div className="tc-skel tc-skel-panel" style={{ minHeight: 280 }} />
            <div className="tc-skel tc-skel-panel" style={{ minHeight: 280 }} />
            <div className="tc-skel tc-skel-panel" style={{ minHeight: 280 }} />
          </div>
        ) : (
          <div className="corpus-layout">
            <div className="tc-skel tc-skel-panel" style={{ minHeight: 260 }} />
            <div className="tc-skel tc-skel-panel" style={{ minHeight: 360 }} />
          </div>
        )}
      </main>
    );
  }
  const { architectures, sources, storage } = gallery.data;
  const source = sources.find(s => s.id === selected) ?? sources[0];
  const meta = source?.metadata;
  const model = architectures.find(m => m.id === selected) ?? architectures[0];
  const choice = input || (sources.length ? 'raw:' + sources[0].id : datasets.data?.[0]?.id ?? '');
  const raw = sources.find(s => choice === 'raw:' + s.id);
  const error = useRaw.error && <div className="alert alert-danger" role="alert">{useRaw.error.message}</div>;
  const busy = useRaw.isPending;
  return <main className="overview-page gallery">
    <header>
      <h1>{models ? '模型广场' : '数据广场'}</h1>
      <p>{models ? '选择基础架构，使用自己的数据训练分词器，从随机权重开始预训练。' :
        '预览未经划分的原始记录，按需映射字段、清洗和划分，生成自己的数据集。'}</p>
    </header>
    {(models ? !model : !source) ? <div className="gallery-panel">暂无上架的{models ? '模型架构' : '原始数据'}</div> : models ? <>
      <div className="architecture-list" role="group" aria-label="选择模型架构">
        {architectures.map(arch => <button key={arch.id} className="architecture" disabled={busy}
          aria-pressed={arch.id === model.id} onClick={() => select(arch.id)}>
          <span className="gallery-title">{arch.name}{arch.id === model.id && <CheckCircleFilled />}</span>
          <small>{arch.family}</small>
          <span className="arch-summary">{arch.description}</span>
          {traits[arch.engine].map((value,n) => <span className="arch-trait" key={n}>
            <span>{['位置表示','归一化','激活函数'][n]}</span><b>{value}</b>
          </span>)}
        </button>)}
      </div>
      <section className="gallery-panel training-choice">
        <div><h2>{model.name} 预训练</h2>
          <p>初始配置为 {model.n_layer} 层、{model.n_head} 个注意力头、{model.n_embd} 维隐藏层，可在下一步修改。</p></div>
        <label className="form-field"><span>训练数据</span>
          <SelectField value={choice} disabled={busy} onChange={nextVal => {setInput(nextVal); useRaw.reset();}}>
            {!choice && <option value="">暂无可用数据集</option>}
            <optgroup label="数据广场 · 先清洗再训练">{sources.map(s =>
              <option key={s.id} value={'raw:' + s.id}>{s.name} · {s.metadata.language}</option>)}</optgroup>
            <optgroup label="已有数据集 · 直接训练">{datasets.data?.map(d =>
              <option key={d.id} value={d.id}>{d.name} · v{d.version}</option>)}</optgroup>
          </SelectField>
        </label>
        <button className="btn-primary" disabled={busy || (!raw && !datasets.data?.some(d => d.id === choice))}
          onClick={() => raw ? useRaw.mutate(raw)
          : onLaunch({mode:'pipeline', architecture:model, inputs:{dataset:choice}})}>
          {busy ? '正在准备…' : '配置训练'} <ArrowRightOutlined />
        </button>
        <p className="gallery-note">{raw ? '将登记原始数据，并创建数据准备、分词与模型、预训练三个阶段的草稿。' :
          '请确保数据集含有训练文本字段。下一步可设置分词与模型、预训练两个阶段。'}提交后才会运行。</p>
        {datasets.isError && <div role="alert">已有数据集加载失败。<button className="btn-link" onClick={() => void datasets.refetch()}>重试</button></div>}
        {error}
      </section>
    </> : <div className="corpus-layout">
      <aside aria-label="原始数据列表">
        {sources.map(s => <button key={s.id} aria-pressed={s.id === source.id} disabled={busy}
          onClick={() => {select(s.id); setSample(0); useRaw.reset();}}>
          <FileTextOutlined /><span><b>{s.name}</b><small>{s.metadata.language} · {s.metadata.category} · {s.metadata.rows.toLocaleString()} 条</small></span>
        </button>)}
      </aside>
      <section className="gallery-panel">
        <div className="corpus-head">
          <div><h2>{source.name}</h2><p>{source.description}</p></div>
          <button className="btn-primary" disabled={busy} onClick={() => useRaw.mutate(source)}>
            {busy ? '正在登记…' : '处理原始数据'} <ArrowRightOutlined />
          </button>
        </div>
        {error}
        <div className="corpus-facts">
          <span>{meta.rows.toLocaleString()} 条记录</span><span>{meta.fields.length} 个字段</span>
          <span>JSONL · {formatBytes(meta.bytes)}</span>
          <span><DatabaseOutlined /> {meta.storage === 'hdfs' ? 'HDFS · 已存储' : storage === 'hdfs' ? '首次处理时写入 HDFS' : '共享存储'}</span>
        </div>
        <div className="corpus-head">
          <h3>原始记录预览</h3>
          <div className="segmented">{meta.preview.map((_,i) => <button key={i} className={sample === i ? 'active' : ''}
            aria-pressed={sample === i} onClick={() => setSample(i)}>样本 {i+1}</button>)}</div>
        </div>
        <dl className="sample-rows">{meta.fields.map(field => <div key={field}><dt>{field}</dt><dd>{(meta.preview[sample] ?? meta.preview[0])[field]}</dd></div>)}</dl>
        <div className="corpus-head"><small title={source.revision}>版本 {source.revision.slice(0,12)}</small>
          {meta.source.url && <a href={meta.source.url} target="_blank" rel="noreferrer">查看原文</a>}</div>
        <p>选用后会登记到你的原始数据中。处理任务会生成独立版本，保留原始记录。</p>
      </section>
    </div>}
    {!models && examples.data?.some(item => item.metadata.import_config) && <section className="gallery-panel">
      <h2>官方数据集导入</h2>
      <p>选择预设后可调整分集、字段和行数。提交后由服务器联网下载。只想快速试跑时，可在数据集页选择离线官方示例。</p>
      <div className="dataset-presets">{examples.data.map(item => {
        const cfg = item.metadata.import_config;
        const source = item.metadata.source;
        return cfg && <article key={item.id}>
          <h3>{item.name}</h3><small>{cfg.repo_id} · {cfg.subset}</small>
          <small>{Object.values(cfg.splits).join(' / ')} · <a href={source?.license_url} target="_blank"
            rel="noreferrer">{source?.license}</a></small>
          <button className="btn-secondary" onClick={() => onLaunch({mode:'task',stage:'import-dataset',config:cfg})}>
            导入 {item.name}
          </button>
        </article>;
      })}</div>
    </section>}
  </main>;
}
