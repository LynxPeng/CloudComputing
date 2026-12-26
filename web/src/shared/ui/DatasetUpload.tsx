import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Checkbox, Input, Modal, Popconfirm } from 'antd';
import { api } from '@/shared/api/client';
import { uploadFile, type Progress, type Upload } from '@/shared/api/chunkUpload';
import { formatBytes } from '@/shared/domain/types';
import { UploadMeter } from './UploadMeter';

type Result = { asset_id:string; version_id:string; bytes:number; source_format:string };
type Pending = Upload<{name:string;collection_id:string|null}> & {result:Result|null};
type Summary = {hdfs:boolean;uploads:Pending[]};
const endpoint = '/datasets/uploads';
const queryKey = ['dataset-uploads'];

export function useDatasetUploads(enabled=true) {
  return useQuery({queryKey, enabled, queryFn:({signal})=>api<Summary>(endpoint,{signal}),staleTime:0});
}

export function DatasetUpload({asset,initialAppend,close,done}:{
  asset?:{id:string;name:string};initialAppend?:boolean;close:()=>void;done:(result:Result,filename:string)=>void;
}) {
  const client = useQueryClient();
  const pending = useDatasetUploads();
  const [file,select] = useState<File>();
  const [session,remember] = useState<Pending>();
  const [name,setName] = useState('');
  const [append,setAppend] = useState(!!asset && !!initialAppend);
  const [busy,setBusy] = useState(false);
  const [paused,setPaused] = useState(false);
  const [progress,report] = useState<Progress>();
  const [error,setError] = useState('');
  const ref = useRef<AbortController|null>(null);
  useEffect(() => () => ref.current?.abort(),[]);
  const hdfs = pending.data?.hdfs;
  const complete = session && session.uploaded === session.size;
  function leave() {
    void client.invalidateQueries({queryKey});
    close();
  }
  function resume(item:Pending) {
    remember(item);
    select(undefined);
    setError('');
    setPaused(false);
    report(undefined);
  }
  async function discard(item:Pending) {
    setError('');
    try {
      await api(endpoint+'/'+item.id,{method:'DELETE'});
      await pending.refetch();
    } catch (e) { setError((e as Error).message); }
  }
  async function submit() {
    if (busy || (!file && !complete) || hdfs === undefined) return;
    const controller = new AbortController();
    const signal = controller.signal;
    ref.current = controller;
    setBusy(true);
    setPaused(false);
    setError('');
    const draft = session?.draft ?? {name:name.trim() || undefined,collection_id:append ? asset?.id : undefined};
    try {
      let result:Result;
      if (hdfs) {
        let latest = session;
        await uploadFile<Pending>(file,draft,session,signal,item=>{latest=item;remember(item);},report,endpoint);
        if (!latest?.result) throw new Error('尚未登记数据集，请继续处理');
        result = latest.result;
      } else {
        if (session || !file) throw new Error('请等待 HDFS 恢复后继续');
        if (file.size > 16 * 1024 ** 2) throw new Error('当前部署未启用 HDFS，直传上限为 16 MiB');
        const params = new URLSearchParams();
        if (draft.collection_id) params.set('collection_id',draft.collection_id);
        else params.set('name',draft.name || file.name.replace(/\.[^.]+$/,'').slice(0,128));
        const type = file.name.toLowerCase().endsWith('.parquet')?'application/vnd.apache.parquet':'application/x-ndjson';
        result = await api<Result>('/datasets?'+params,{method:'POST',headers:{'Content-Type':type},body:file,signal});
      }
      await Promise.all([queryKey,['assets'],['launcher','catalog']].map(key=>client.invalidateQueries({queryKey:key})));
      if (!signal.aborted) done(result,session?.filename ?? file?.name ?? '个人数据集');
    } catch (e) {
      if (signal.aborted) setPaused(true);
      else setError((e as Error).message);
    } finally {
      ref.current = null;
      setBusy(false);
    }
  }
  return <Modal open title="上传个人数据集" width={590} footer={null} closable={!busy} keyboard={!busy}
    maskClosable={false} onCancel={leave}>
    <div className="personal-upload">
      {pending.isLoading && <p>正在读取上传记录…</p>}
      {pending.error && <Alert type="error" title="无法读取上传记录" action={<Button onClick={()=>void pending.refetch()}>重试</Button>}/>}
      {!session && !busy && !!pending.data?.uploads.length && <div className="upload-history">
        {pending.data.uploads.map(item=><section key={item.id}>
          <strong>{item.draft.name} · {item.filename}</strong>
          <UploadMeter label={item.draft.collection_id?'追加版本 · 已确认':'新数据集 · 已确认'}
            total={item.size} bytes={item.uploaded}/>
          {item.error && <p role="alert">{item.error}</p>}
          <footer>
            <Popconfirm title="放弃这次上传并清理分片？" okText="放弃上传" cancelText="保留" onConfirm={()=>discard(item)}>
              <Button type="text" danger>放弃</Button>
            </Popconfirm>
            <Button disabled={!hdfs || item.state==='invalid'} onClick={()=>resume(item)}>
              {item.uploaded<item.size?'继续上传':'继续处理'}
            </Button>
          </footer>
        </section>)}
      </div>}
      {session ? <section>
        <strong>{session.draft.name} · {session.filename}</strong>
        <p>{session.draft.collection_id?'追加为原数据集的新版本':'保存为新的个人数据集'} · HDFS 已确认 {formatBytes(session.uploaded)} / {formatBytes(session.size)}</p>
      </section> : <>
        {asset && <Checkbox checked={append} disabled={busy} onChange={e=>setAppend(e.target.checked)}>
          追加为「{asset.name}」的新版本</Checkbox>}
        {!append && <label className="form-field"><span>资产名称</span>
          <Input aria-label="资产名称" placeholder="留空使用文件名" disabled={busy} value={name} maxLength={128}
            onChange={e=>setName(e.target.value)}/></label>}
      </>}
      {!complete && <label className="form-field"><span>{session && !file?'重新选择原文件':'选择数据文件'}</span>
        {session && !file && <p>请重新选择 {session.filename}，核对文件指纹后从已确认位置继续。</p>}
        <input type="file" aria-label="选择上传文件" accept=".jsonl,.ndjson,.parquet" disabled={busy}
          onChange={e=>{select(e.target.files?.[0]);setError('');}}/>
      </label>}
      {!session && hdfs!==undefined && <p>{hdfs?
        '支持 JSONL、NDJSON 和 Parquet。文件按 4 MiB 分片存入个人 HDFS 目录。刷新或断网后，可在这里选择原文件续传。':
        '本环境未启用 HDFS，使用共享卷直传，最大 16 MiB。'}</p>}
      {busy && progress && <UploadMeter {...progress}/>}
      {!busy && session && <UploadMeter label={paused && !complete?'已暂停':'已确认分片'} bytes={session.uploaded} total={session.size}/>}
      {error && <Alert type="error" title={error}/>}
      <footer>
        {busy && hdfs ? <Button onClick={()=>ref.current?.abort()}>{complete?'稍后查看':'暂停上传'}</Button> :
          <Button disabled={busy} onClick={leave}>{session?'关闭':'取消'}</Button>}
        <Button type="primary" loading={busy} disabled={hdfs===undefined || !!session && !hdfs ||
          (!file && !complete) || session?.state==='invalid'} onClick={()=>void submit()}>
          {busy?'处理中':complete?'继续处理':session?'继续上传':'确认上传'}
        </Button>
      </footer>
    </div>
  </Modal>;
}
