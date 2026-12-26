// @vitest-environment node
import { expect, test, vi } from 'vitest';
import { chunkSize, uploadFile, type Upload } from '@/features/gallery/upload';
import { api, putBinary } from '@/shared/api/client';

vi.mock('@/shared/api/client', () => ({ api:vi.fn(), putBinary:vi.fn(), post:(data:object)=>({body:JSON.stringify(data)}) }));

test('pause after a confirmed part, reject a different file, and resume from the server offset', async () => {
  const bytes = new Uint8Array(chunkSize + 5);
  const file = new File([bytes],'corpus.jsonl');
  const pause = new AbortController();
  let session:Upload;
  vi.mocked(api).mockImplementation(async (url,init) => {
    if (init?.body) {
      const body = JSON.parse(String(init.body));
      session = {...body,id:'one',uploaded:0,chunk_size:chunkSize,state:'uploading'};
    }
    if (url.endsWith('/complete')) session.state = 'ready';
    return session;
  });
  const parts:number[] = [];
  vi.mocked(putBinary).mockImplementation(async (url,blob,signal,notify) => {
    signal.throwIfAborted();
    parts.push(Number(url.split('/parts/')[1].split('?')[0]));
    notify(blob.size);
    session = {...session, uploaded:session.uploaded+blob.size};
    if (parts.length === 1) pause.abort();
    return session;
  });
  const progress = vi.fn();
  const run = (file:File,signal:AbortSignal,prior?:Upload) => uploadFile(file,{},prior,signal,vi.fn(),progress);
  await expect(run(file,pause.signal)).rejects.toMatchObject({name:'AbortError'});
  expect(session!.uploaded).toBe(chunkSize);
  bytes[0]=1;
  const active = new AbortController();
  await expect(run(new File([bytes],file.name),active.signal,session!)).rejects.toThrow(/不一致/);
  expect(parts).toEqual([0]);
  await expect(run(file,active.signal,session!)).resolves.toBe('one');
  expect(parts).toEqual([0,1]);
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({label:'等待 HDFS 确认',bytes:file.size}));
});
