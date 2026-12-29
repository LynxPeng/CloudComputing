import type { AssetVersion, Stage } from './types';
import { benchmarkFields, usesGeneration } from './evaluation';

export type OfficialExample = {
  id: string;
  name: string;
  kind: 'dataset' | 'model';
  revision: string;
  description: string;
  metadata: {
    parameters?: number;
    objective?: string;
    context_length?: number;
    fields?: string[];
    import_config?: {repo_id: string; revision: string; subset: string; fields: Record<string,string>;
      splits: Record<string,string>; max_rows_per_split: number};
    source?: { license?: string; url?: string; license_url?: string };
    counts?: Record<'train' | 'validation' | 'test', number>;
  };
};

export type ExampleVersion = {
  id: string;
  asset_id: string;
};

export function supportsExample(item: OfficialExample, slot: string, stage: Stage, metric?: unknown) {
  if (stage.startsWith('import-') || stage === 'prepare-data') return false;
  if (slot === 'baseline' || slot === 'model') {
    if (item.kind !== 'model' || stage === 'prepare-model' || (slot === 'baseline' && stage !== 'evaluate')) return false;
    const masked = item.metadata.objective === 'masked_lm';
    if (stage === 'evaluate') return masked === (metric === 'masked_lm');
    return !masked || stage === 'pretrain' || stage === 'continue-pretrain';
  }
  if (slot !== 'dataset' || item.kind !== 'dataset') return false;
  const fields = item.metadata.fields ?? [];
  const benchmark = stage === 'evaluate' && benchmarkFields(metric);
  if (benchmark) return benchmark.every(key => fields.includes(key));
  if (stage === 'sft' || (stage === 'evaluate' && usesGeneration(metric))) {
    return fields.includes('prompt') && fields.includes('completion');
  }
  return fields.includes(stage === 'grpo' ? 'prompt' : 'text');
}

export function registeredExample(version: Pick<AssetVersion, 'metadata'>, items: OfficialExample[]) {
  const source = version.metadata?.source;
  if (
    !source ||
    typeof source !== 'object' ||
    !('provider' in source) ||
    source.provider !== 'traincloud' ||
    !('example_id' in source) ||
    !('revision' in source)
  ) {
    return undefined;
  }
  return items.find((item) => item.id === source.example_id && item.revision === source.revision);
}
