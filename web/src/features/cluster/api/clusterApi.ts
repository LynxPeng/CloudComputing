import { useQuery } from '@tanstack/react-query';
import { api } from '@/shared/api/client';

export type ClusterIdentity = { name: string; namespace?: string; created_at?: string };

type ClusterNode = ClusterIdentity & {
  cpu_model: string | null;
  devices: {
    name: string;
    uuid: string;
    memory_total: number;
    memory_used: number;
    utilization: number | null;
    temperature: number | null;
  }[];
  ready: boolean;
  unschedulable: boolean;
  cpu_capacity: number;
  cpu_used: number | null;
  memory_capacity: number;
  memory_used: number | null;
  gpu: Record<string, { allocatable: number; requested: number }>;
  gpu_model: string | null;
  pod_count: number;
  pod_capacity: number;
  version: string;
  os: string;
  kernel: string;
  runtime: string;
  architecture: string;
  environment: string;
  addresses: { type: string; address: string }[];
  metrics_at: string | null;
};

export type ClusterPod = ClusterIdentity & {
  node: string;
  phase: string;
  reason: string | null;
  ready: number;
  containers: number;
  restarts: number;
  cpu_used: number | null;
  memory_used: number | null;
};

type ClusterSnapshot = {
  status: string;
  updated_at: string;
  sources: Record<string, string>;
  nodes: ClusterNode[];
  pods: ClusterPod[];
  workloads: (ClusterIdentity & { kind: string; ready: number; desired: number })[];
  network: (ClusterIdentity & {
    kind: string;
    type: string;
    addresses: string[];
    cluster_ip: string;
    hosts: string[];
    ports: { port: number; protocol: string; node_port: number | null }[];
  })[];
  volumes: (ClusterIdentity & { phase: string; capacity: string; storage_class: string; access_modes: string[] })[];
  virtual_machines: (ClusterIdentity & { status: string; node: string; vcpus: number; memory: string })[];
  events: (ClusterIdentity & { reason: string; message: string; object: string; time: string })[];
};

const clusterKeys = {
  snapshot: ['admin', 'cluster'] as const,
};

export function useClusterSnapshot() {
  return useQuery({
    queryKey: clusterKeys.snapshot,
    queryFn: ({ signal }) => api<ClusterSnapshot>('/admin/cluster', { signal }),
    refetchInterval: 20_000,
  });
}
