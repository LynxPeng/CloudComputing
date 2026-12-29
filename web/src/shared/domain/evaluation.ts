export const metricLabels: Record<string, string> = {
  perplexity: '困惑度 (Perplexity)',
  masked_lm: '掩码词元准确率 (MLM)',
  exact_match: '精确匹配率 (Exact Match)',
  f1: 'F1',
  bleu: 'BLEU',
  rouge: 'ROUGE-1 / 2 / L',
  mmlu: 'MMLU · 英文选择题',
  ceval: 'C-Eval · 中文选择题',
  gsm8k: 'GSM8K · 数学应用题',
  weighted: '自定义加权评分',
  python: 'Python 评测插件',
};
export const scoreLabels: Record<string, string> = {
  rouge1: 'ROUGE-1', rouge2: 'ROUGE-2', rougeL: 'ROUGE-L',
  exact_match: '精确匹配率', f1: 'F1', bleu: 'BLEU',
  macro_accuracy: '分科平均准确率',
};
export function benchmarkFields(metric: unknown): string[] | undefined {
  switch (metric) {
    case 'mmlu': return ['question', 'choices', 'answer'];
    case 'ceval': return ['question', 'A', 'B', 'C', 'D', 'answer'];
    case 'gsm8k': return ['question', 'answer'];
  }
}
export function usesGeneration(metric: unknown) {
  return ['exact_match', 'f1', 'bleu', 'rouge', 'weighted', 'python'].includes(String(metric));
}
export const defaultWeights: Record<string, number> = { exact_match: 1, f1: 1 };
