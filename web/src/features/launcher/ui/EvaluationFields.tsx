import { ChoiceField, RangeField, ToggleField } from '@/shared/ui/ParameterFields';
import { SelectField } from '@/shared/ui/SelectField';
import { useEffect, useRef, useState } from 'react';
import { api, post } from '@/shared/api/client';
import { benchmarkFields, defaultWeights, metricLabels, scoreLabels, usesGeneration } from '@/shared/domain/evaluation';
import { isRecord } from '@/shared/domain/types';

type Config = Record<string, unknown>;
type Props = { config: Config; isAdmin: boolean; onUpdate: (patch: Config) => void };

function PluginFields({ config, onUpdate }: Omit<Props, 'isAdmin'>) {
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const latest = useRef(onUpdate);
  useEffect(() => { latest.current = onUpdate; });
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  async function upload(file: File) {
    setLoading(true);
    setStatus('');
    try {
      const result = await api<{plugin_id:string; sha256:string; functions:string[]}>(
        '/evaluation/metrics', post({source: await file.text()}));
      if (!mounted.current) return;
      latest.current({ plugin_id:result.plugin_id, plugin_sha256:result.sha256, function:result.functions[0] });
      setStatus('已登记插件，可用函数为 ' + result.functions.join('、'));
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '上传失败');
    } finally {
      setLoading(false);
    }
  }
  return <>
    <label className="form-field"><span>上传评测函数</span>
      <input type="file" accept=".py" disabled={loading} onChange={e => {
        const file = e.target.files?.[0];
        if (file) void upload(file);
      }} />
    </label>
    <label className="form-field"><span>评测插件 ID</span>
      <input required value={String(config.plugin_id ?? '')} onChange={e => onUpdate({plugin_id:e.target.value})} />
    </label>
    <label className="form-field"><span>文件摘要 SHA-256</span>
      <input required pattern="[a-f0-9]{64}" value={String(config.plugin_sha256 ?? '')}
        onChange={e => onUpdate({plugin_sha256:e.target.value})} />
    </label>
    <label className="form-field"><span>函数入口</span>
      <input placeholder="metric" value={String(config.function ?? '')} onChange={e => onUpdate({function:e.target.value || undefined})} />
    </label>
    <ChoiceField label="评分方向" value={String(config.higher_is_better ?? true)}
      options={{true:'越高越好', false:'越低越好'}} onChange={v => onUpdate({higher_is_better:v === 'true'})} />
    <p role="status" className="muted text-xs">{loading ? '正在上传…' : status ||
      '仅在允许 Python 评测的部署中可用。函数接收 predictions、references、rows、parameters，返回一个有限数值。可在 JSON 模式设置 parameters。'}</p>
  </>;
}

export function EvaluationFields({config, isAdmin, onUpdate}: Props) {
  const metric = String(config.metric ?? 'perplexity');
  const benchmark = benchmarkFields(metric);
  const weights = isRecord(config.weights) ? config.weights : defaultWeights;
  function changeMetric(next: string) {
    const keep = new Set(['split', 'max_samples']);
    if (usesGeneration(metric) && usesGeneration(next)) {
      for (const key of ['prompt_field','target_field','max_new_tokens','prompt_template']) keep.add(key);
    }
    const clear = Object.fromEntries(Object.keys(config).filter(key => !keep.has(key)).map(key => [key, undefined]));
    onUpdate({...clear, metric:next, ...(benchmarkFields(next) && {split:next === 'ceval' ? 'validation' : 'test'})});
  }
  function numberField(key: string, label: string, min: number, max: number, fallback?: number) {
    if (fallback !== undefined && key !== 'seed') return <RangeField label={label}
      min={min} max={max} step={1} fallback={fallback} value={String(config[key] ?? '')}
      onChange={v => onUpdate({[key]: v ? Number(v) : undefined})} />;
    return <label className="form-field"><span>{label}</span>
      <input type="number" min={min} max={max} placeholder={fallback === undefined ? '全部样本' : String(fallback)}
        value={String(config[key] ?? '')} onChange={e => onUpdate({[key]:e.target.value ? e.target.valueAsNumber : undefined})} />
    </label>;
  }
  function textField(key: string, label: string, fallback: string) {
    return <label className="form-field"><span>{label}</span>
      <input placeholder={fallback} value={String(config[key] ?? '')}
        onChange={e => onUpdate({[key]:e.target.value || undefined})} />
    </label>;
  }
  return <div className="form-grid-3 evaluation-fields">
    <ChoiceField label="评估分集" value={String(config.split ?? (metric === 'ceval' ? 'validation' : 'test'))}
      options={{test:'测试集', validation:'验证集', ...(!benchmark && {train:'训练集'})}}
      onChange={split => onUpdate({split})} />
    <label className="form-field"><span>评估指标</span>
      <SelectField value={metric} onChange={changeMetric}>
        {Object.entries(metricLabels).map(([key,label]) => (key !== 'python' || isAdmin) &&
          <option key={key} value={key}>{label}</option>)}
      </SelectField>
    </label>
    {numberField('max_samples','最多评估样本数',1,1000000)}
    {benchmark && <>
      {numberField('few_shot','示例题数',0,metric === 'gsm8k' ? 8 : 5,0)}
      <ChoiceField label="提示格式" value={String(config.prompt_style ?? 'compact')}
        options={{compact:'精简题面', standard:'含任务说明'}} onChange={v => onUpdate({prompt_style:v})} />
      {metric === 'gsm8k' && <>
        {numberField('max_new_tokens','最大生成 Token 数',1,4095,64)}
        <label className="form-field"><span>最终答案提取</span>
          <SelectField value={String(config.answer_extraction ?? 'strict')} onChange={v => onUpdate({answer_extraction:v})}>
            <option value="strict">#### 后的数值或单独数值</option>
            <option value="last_number">无 #### 时取最后一个数值</option>
          </SelectField>
        </label>
      </>}
      <p className="muted text-xs">需要 {benchmark.join('、')} 字段。
        {metric === 'ceval' && '公开题库请使用带答案的验证集。'}
        {metric === 'gsm8k' ? '无法解析的答案计为错误。' : '按选项字母的条件概率评分。'}
        示例取自同科目训练集，超出上下文时请减少示例题数。</p>
    </>}
    {['perplexity','masked_lm'].includes(metric) && <>
      {numberField('sequence_length','评估序列长度',metric === 'masked_lm' ? 3 : 2,4096,128)}
      {textField('text_field','评估文本字段','text')}
    </>}
    {metric === 'masked_lm' && <>
      <RangeField label="评估掩码比例" min={0} dragMin={0.01} max={1} dragStep={0.01} percent
        error={config.mlm_probability === 0 ? '须大于 0' : undefined}
        fallback={0.15} value={String(config.mlm_probability ?? '')}
        onChange={v => onUpdate({mlm_probability:v ? Number(v) : undefined})} />
      {numberField('seed','掩码随机种子',0,2147483647,42)}
      <p className="muted text-xs">仅适用于双向 BERT。使用相同的分词器、长度和随机种子可复现掩码位置。</p>
    </>}
    {usesGeneration(metric) && <>
      {numberField('max_new_tokens','最大生成 Token 数',1,4095,16)}
      {textField('prompt_field','提问字段','prompt')}
      {textField('target_field','参考答案字段','completion')}
      <label className="form-field"><span>评估提示模板</span>
        <textarea rows={2} placeholder="默认在 {prompt} 后换行" value={String(config.prompt_template ?? '')}
          onChange={e => onUpdate({prompt_template:e.target.value || undefined})} />
      </label>
      <p className="muted text-xs">模板须包含一个 <code>{'{prompt}'}</code>。请与训练时的提问格式保持一致，包括换行。</p>
    </>}
    {metric === 'f1' && <label className="form-field"><span>F1 平均方式</span>
      <SelectField value={String(config.f1_average ?? 'token')}
        onChange={v => onUpdate({f1_average:v, lowercase:undefined, tokenization:undefined})}>
        <option value="token">问答 · 词元重叠</option><option value="macro">分类 · 宏平均</option>
        <option value="micro">分类 · 微平均</option><option value="weighted">分类 · 按类别样本数加权</option>
      </SelectField>
    </label>}
    {metric === 'bleu' && numberField('bleu_order','最高 n-gram 阶数',1,4,4)}
    {(['bleu','rouge'].includes(metric) || (metric === 'f1' && (config.f1_average ?? 'token') === 'token')) && <>
      <label className="form-field"><span>评测分词</span>
        <SelectField value={String(config.tokenization ?? 'auto')} onChange={v => onUpdate({tokenization:v})}>
          <option value="auto">中英文自动切分</option><option value="char">逐字符</option><option value="whitespace">按空白切分</option>
        </SelectField>
      </label>
      <ToggleField label="忽略大小写" checked={config.lowercase === true}
        onChange={lowercase => onUpdate({lowercase})} />
    </>}
    {metric === 'weighted' && <>
      {['exact_match','f1','bleu','rougeL'].map(key => <label key={key} className="form-field">
        <span>{scoreLabels[key]} 权重</span>
        <input type="number" step="any" min={0} max={1e6} value={String(weights[key] ?? 0)}
          onChange={e => onUpdate({weights:{...weights,[key]:Number(e.target.value)}})} />
      </label>)}
      <p className="muted text-xs">按权重之和归一化，至少一项权重大于零。F1 使用词元重叠，BLEU 最高取 4 阶。</p>
    </>}
    {metric === 'python' && isAdmin && <PluginFields config={config} onUpdate={onUpdate} />}
  </div>;
}
