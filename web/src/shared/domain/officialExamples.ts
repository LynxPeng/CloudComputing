import type { AssetVersion, Stage } from './types';

export type OfficialExample = {
  id: string;
  name: string;
  kind: 'dataset' | 'model';
  revision: string;
  description: string;
  metadata: {
    parameters?: number;
    context_length?: number;
    fields?: string[];
    counts?: Record<'train' | 'validation' | 'test', number>;
  };
};

export type ExampleVersion = {
  id: string;
  asset_id: string;
};

export function supportsExample(item: OfficialExample, slot: string, stage: Stage, metric?: unknown) {
  if (stage.startsWith('import-') || stage === 'prepare-data') return false;
  if (slot === 'baseline') return stage === 'evaluate' && item.kind === 'model';
  if (slot === 'model') return stage !== 'prepare-model' && item.kind === 'model';
  if (slot !== 'dataset' || item.kind !== 'dataset') return false;
  const fields = item.metadata.fields ?? [];
  if (stage === 'sft' || (stage === 'evaluate' && metric === 'exact_match')) {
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
