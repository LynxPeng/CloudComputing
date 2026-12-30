import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, test, vi } from 'vitest';
import GalleryAdmin from '@/features/gallery/GalleryAdmin';
import Gallery from '@/features/gallery/Gallery';
import { renderWithProviders, jsonResponse } from './testUtils';

test('saves a template as a draft and confirms publication with the latest version', async () => {
  const user = userEvent.setup();
  const rows: Record<string,unknown>[] = [];
  const fetcher = vi.fn(async (url:string, options:RequestInit) => {
    if (options.method === 'POST') {
      const body = JSON.parse(String(options.body));
      if (url.endsWith('/publication')) {
        rows[0] = {...rows[0], published:body.published, version:2};
      } else {
        rows.push({...body, id:'model-1', version:1, published:false, payload:body.recipe,updated_at:'2026-12-26T00:00:00Z'});
      }
      return jsonResponse(rows[0]);
    }
    return jsonResponse({items:rows,engines:{gpt2:'GPT-2',bert_mlm:'BertForMaskedLM',qwen2:'Qwen2ForCausalLM'},hdfs:false});
  });
  vi.stubGlobal('fetch',fetcher);
  renderWithProviders(<GalleryAdmin />);
  const add = screen.getByText('添加模型架构').closest('button')!;
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  const editor = within(await screen.findByRole('dialog'));
  await user.type(editor.getByLabelText('名称'),'小型模型');
  await user.type(editor.getByLabelText('说明'),'试验配置');
  await user.click(editor.getByLabelText('架构实现'));
  await user.click(screen.getByRole('option', { name: /BertForMaskedLM/ }));
  expect(editor.getByLabelText('词表大小')).toHaveAttribute('min','263');
  await user.click(editor.getByLabelText('架构实现'));
  await user.click(screen.getByRole('option', { name: /Qwen2ForCausalLM/ }));
  expect(editor.getByLabelText('词表大小')).toHaveAttribute('min','260');
  await user.click(editor.getByText('保存草稿'));
  await screen.findByText('未上架',{selector:'span'});
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(rows[0]).toMatchObject({name:'小型模型',published:false,payload:{engine:'qwen2',n_head:4}});
  await user.click(screen.getByRole('button',{name:'上架'}));
  await user.click(await screen.findByText('确认上架'));
  await waitFor(() => expect(rows[0].published).toBe(true));
  const call=fetcher.mock.calls.find(([url])=>url.endsWith('/model-1/publication'));
  expect(JSON.parse(String(call![1].body))).toEqual({version:1,published:true});
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await user.click(screen.getByRole('button',{name:'数据广场'}));
  expect(screen.getByText('添加原始数据集').closest('button')).toBeDisabled();
});

test('recovers the draft and HDFS progress from a previous session', async () => {
  const user = userEvent.setup();
  vi.stubGlobal('fetch', async () => jsonResponse({items:[],engines:{},hdfs:true,uploads:[{
    id:'resume',draft:{name:'旧表单',description:'示例',language:'中文',category:'新闻'},
    filename:'news.jsonl',size:8388608,uploaded:4194304,state:'uploading',
  }]}));
  renderWithProviders(<GalleryAdmin/>);
  await user.click(screen.getByRole('button',{name:'数据广场'}));
  expect(await screen.findByText('50%')).toBeInTheDocument();
  await user.click(screen.getByText('继续上传'));
  const editor = within(await screen.findByRole('dialog'));
  expect(editor.getByLabelText('名称')).toHaveValue('旧表单');
  expect(editor.getByLabelText('重新选择原文件')).toBeRequired();
  expect(editor.getByRole('progressbar')).toHaveAttribute('value','4194304');
});

test.each([true,false])('empty published gallery has a usable state for models=%s', async models => {
  vi.stubGlobal('fetch', async (url:string) => jsonResponse(url.includes('asset-versions') || url.endsWith('/examples') ? [] :
    {architectures:[],sources:[],storage:'hdfs'}));
  renderWithProviders(<Gallery models={models} onLaunch={vi.fn()} />);
  expect(await screen.findByText(/暂无上架的/)).toBeInTheDocument();
});

test('a dataset preset opens an editable import without starting a download', async () => {
  const config = {repo_id:'openai/gsm8k', subset:'main', revision:'a'.repeat(40),
    splits:{train:'train',test:'test'}, fields:{question:'question',answer:'answer'}, max_rows_per_split:10000};
  const fetcher = vi.fn(async (url:string) => jsonResponse(url.endsWith('/examples') ?
    [{id:'gsm8k',name:'GSM8K',kind:'dataset',metadata:{import_config:config}}] :
    {architectures:[],sources:[],storage:'hdfs'}));
  vi.stubGlobal('fetch',fetcher);
  const launch = vi.fn();
  renderWithProviders(<Gallery models={false} onLaunch={launch} />);
  await userEvent.setup().click(await screen.findByRole('button',{name:'导入 GSM8K'}));
  expect(launch).toHaveBeenCalledWith({mode:'task',stage:'import-dataset',config});
  expect(fetcher.mock.calls.every(([url]) => url.endsWith('/gallery') || url.endsWith('/examples'))).toBe(true);
});
