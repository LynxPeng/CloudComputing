import { useQuery } from '@tanstack/react-query';
import type { Architecture } from '../domain/types';
import { api } from './client';

export type Source = {
  id: string; name: string; description: string; revision: string;
  metadata: { language: string; category: string; rows: number; bytes: number; fields: string[];
    preview: Record<string,string>[]; source: { url?: string }; storage?: string; sha256: string };
};
type Library = { architectures: Architecture[]; sources: Source[]; storage: 'shared' | 'hdfs' };

export function useGallery(enabled = true) {
  return useQuery({ queryKey:['gallery'], enabled, queryFn: ({signal}) => api<Library>('/gallery',{signal}) });
}

export function modelSettings(model: Architecture) {
  const {engine, n_layer, n_head, n_embd, n_positions, vocab_size} = model;
  return { architecture:engine, gallery_id:model.id, gallery_version:model.version, vocab_size,
    shape:{n_layer,n_head,n_embd,n_positions}, sequence_length:Math.min(128,n_positions) };
}
