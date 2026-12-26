import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import { DatasetUpload } from '@/shared/ui/DatasetUpload';
import { renderWithProviders, jsonResponse } from './testUtils';

const item = {id:'private',filename:'notes.ndjson',size:8388608,uploaded:4194304,
  state:'uploading',draft:{name:'笔记',collection_id:'mine'}};

test('restores the original private target, progress and file prompt after reload', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch',vi.fn(async (url:string) => {
    expect(url).toBe('/api/datasets/uploads');
    return jsonResponse({hdfs:true,uploads:[item]});
  }));
  renderWithProviders(<DatasetUpload asset={{id:'another',name:'另一份数据集'}} close={vi.fn()} done={vi.fn()}/>);
  const modal = within(await screen.findByRole('dialog'));
  await user.click(await modal.findByText('继续上传'));
  expect(modal.getByText('50%')).toBeInTheDocument();
  expect(modal.getByText(/请重新选择 notes.ndjson/)).toBeInTheDocument();
  expect(modal.queryByText(/另一份数据集/)).toBeNull();
  expect(modal.getByText('继续上传').closest('button')).toBeDisabled();
});

test('finishes an interrupted merge without sending the original bytes again', async () => {
  const user = userEvent.setup();
  const full = {...item,uploaded:item.size,state:'failed'};
  const result = {asset_id:'mine',version_id:'private',bytes:item.size,source_format:'jsonl'};
  const done = vi.fn();
  let requested = false;
  vi.stubGlobal('fetch',vi.fn(async (url:string,options:RequestInit) => {
    if(url==='/api/datasets/uploads') return jsonResponse({hdfs:true,uploads:[full]});
    if(url.endsWith('/private/complete') && options.method==='POST') {
      requested = true;
      return jsonResponse({id:item.id},202);
    }
    expect(url).toBe('/api/datasets/uploads/private');
    return jsonResponse(requested?{...full,state:'saved',result}:full);
  }));
  renderWithProviders(<DatasetUpload close={vi.fn()} done={done}/>);
  await user.click(await screen.findByText('继续处理'));
  expect(screen.queryByLabelText('选择上传文件')).toBeNull();
  await user.click(screen.getByText('继续处理'));
  expect(done).toHaveBeenCalledWith(result,'notes.ndjson');
});
