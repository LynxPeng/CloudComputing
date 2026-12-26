import { api, post, putBinary } from '@/shared/api/client';

export type Upload = {
  id:string; filename:string; size:number; chunk_size:number; uploaded:number; verified:number;
  fingerprint:string; error:string|null;
  state:'uploading'|'merging'|'verifying'|'failed'|'invalid'|'ready'|'saved';
  draft:{name:string; description:string; category:string; language:string; id:string|null; version:number};
};
export type Progress = {label:string; bytes:number; total:number; part?:string};
export const uploads = '/admin/gallery/uploads';
export const chunkSize = 4 * 1024 ** 2;

async function hash(data:ArrayBuffer) {
  const digest = await crypto.subtle.digest('SHA-256',data);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
}

export async function uploadFile(file:File|undefined, draft:object, previous:Upload|undefined, signal:AbortSignal,
  remember:(value:Upload)=>void, progress:(value:Progress)=>void) {
  let current = previous && await api<Upload>(uploads+'/'+previous.id,{signal});
  if (current) remember(current);
  if (current?.state === 'invalid') throw new Error(current.error || '数据校验失败');
  if (!current || current.uploaded < current.size) {
    if (!file?.size) throw new Error('请选择非空 JSONL 文件');
    if (file.size > 1024 ** 4) throw new Error('单个文件不能超过 1 TiB');
    if (current && file.size !== current.size) throw new Error('文件大小不符，请重新选择原文件');
    if (!crypto.subtle) throw new Error('计算文件指纹需要使用 HTTPS 或 localhost');
    const step = current?.chunk_size ?? chunkSize;
    const digests:string[] = [];
    const total = file.size;
    for (let offset=0; offset<total; offset+=step) {
      signal.throwIfAborted();
      progress({label:'核对文件指纹',bytes:offset,total});
      digests.push(await hash(await file.slice(offset,offset+step).arrayBuffer()));
    }
    const fingerprint = await hash(new TextEncoder().encode(digests.join('')).buffer);
    signal.throwIfAborted();
    if (current && fingerprint !== current.fingerprint) throw new Error('文件内容与上次不一致，请重新选择原文件');
    if (!current) {
      current = await api<Upload>(uploads,{...post({draft,filename:file.name,size:total,fingerprint}),signal});
      remember(current);
    }
    while (current.uploaded < total) {
      const offset:number = current.uploaded;
      const i = offset / step;
      const blob = file.slice(offset,offset+step);
      const part = '第 '+(i+1)+' / '+digests.length+' 片';
      const update = (n:number) => progress({label:n === blob.size ? '等待 HDFS 确认' : '正在上传',
        bytes:offset+n,total,part});
      update(0);
      current = await putBinary<Upload>(uploads+'/'+current.id+'/parts/'+i+'?digest='+digests[i],blob,signal,update);
      remember(current);
    }
  }
  const path = uploads+'/'+current.id;
  if (current.state !== 'ready' && current.state !== 'saved') {
    progress({label:'等待合并',bytes:0,total:current.size});
    await api(path+'/complete',{method:'POST',signal});
    for (;;) {
      current = await api<Upload>(path,{signal});
      remember(current);
      if (current.state === 'ready' || current.state === 'saved') break;
      if (current.error) throw new Error(current.error);
      progress({label:current.state === 'verifying'?'校验 JSONL 与文件摘要':'合并 HDFS 分片',
        bytes:current.verified,total:current.size});
      await new Promise(resolve => setTimeout(resolve,1000));
    }
  }
  signal.throwIfAborted();
  progress({label:'正在保存目录',bytes:current.size,total:current.size});
  return current.id;
}
