"""Read-only Kubernetes infrastructure inventory; no secrets or workload mutations."""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from threading import Lock
import time
import json
import os

from kubernetes import client, config
from traincloud.hot_cache import cache
from kubernetes.config.config_exception import ConfigException
from kubernetes.client.exceptions import ApiException
from kubernetes.utils.quantity import parse_quantity
from urllib3.exceptions import HTTPError

PATHS = {
    'nodes': '/api/v1/nodes', 'pods': '/api/v1/pods',
    'deployments': '/apis/apps/v1/deployments', 'statefulsets': '/apis/apps/v1/statefulsets',
    'daemonsets': '/apis/apps/v1/daemonsets', 'services': '/api/v1/services',
    'ingresses': '/apis/networking.k8s.io/v1/ingresses', 'volumes': '/api/v1/persistentvolumeclaims',
    'events': '/api/v1/events', 'node_metrics': '/apis/metrics.k8s.io/v1beta1/nodes',
    'pod_metrics': '/apis/metrics.k8s.io/v1beta1/pods',
    'gateways': '/apis/gateway.networking.k8s.io/v1/gateways',
    'virtual_machines': '/apis/kubevirt.io/v1/virtualmachines',
    'vm_instances': '/apis/kubevirt.io/v1/virtualmachineinstances',
}
_cache = None
_cache_time = 0
_lock = Lock()
_worker_nodes = None
_worker_expiry = 0
_worker_lock = Lock()


def worker_nodes():
    """Read only node inventory for admission. A missing inventory is not zero capacity."""
    global _worker_nodes, _worker_expiry
    with _worker_lock:
        key = cache.key("capacity")
        shared = cache.get(key)
        if isinstance(shared, list):
            return shared
        if time.monotonic() >= _worker_expiry:
            try:
                config.load_incluster_config()
                with client.ApiClient() as api:
                    result = collect(api, PATHS["nodes"])
                _worker_nodes = [
                    {"metadata": {"labels": node.get("metadata", {}).get("labels", {})},
                     "status": {"allocatable": node.get("status", {}).get("allocatable", {})}}
                    for node in result["items"]
                ] if result["status"] == "ok" else None
            except ConfigException:
                _worker_nodes = None
            _worker_expiry = time.monotonic() + 10
            if _worker_nodes is not None:
                cache.put(key, _worker_nodes, 10)
        return _worker_nodes


def number(value):
    if value is None:
        return None
    return float(parse_quantity(str(value)))


def identity(item):
    meta = item.get('metadata', {})
    return {'name': meta.get('name'), 'namespace': meta.get('namespace'), 'created_at': meta.get('creationTimestamp')}


def request_list(api, path):
    rows, token = [], None
    for _ in range(20):
        query = [('limit', 500)] + ([('continue', token)] if token else [])
        data = api.call_api(path, 'GET', query_params=query, response_type='object',
                            auth_settings=['BearerToken'], _return_http_data_only=True, _request_timeout=(3, 5))
        rows.extend(data.get('items', []))
        token = data.get('metadata', {}).get('continue')
        if not token:
            return {'status': 'ok', 'items': rows}
    return {'status': 'truncated', 'items': rows}


def collect(api, path):
    try:
        return request_list(api, path)
    except ApiException as error:
        status = 'not_installed' if error.status == 404 else 'forbidden' if error.status == 403 else 'unavailable'
        return {'status': status, 'items': []}
    except (HTTPError, OSError, ValueError):
        return {'status': 'unavailable', 'items': []}


def normalize(resources):
    statuses = {key: value['status'] for key, value in resources.items()}
    def items(key): return resources.get(key, {}).get('items', [])
    node_metrics = {m['metadata']['name']: m for m in items('node_metrics')}
    pod_metrics = {(m['metadata'].get('namespace'), m['metadata']['name']): m for m in items('pod_metrics')}
    nodes, pods = [], []
    hardware = {}
    samples = items('hardware')
    if samples:
        sample = samples[0]
        try:
            age = (datetime.now(timezone.utc) - datetime.fromisoformat(sample['updated_at'].replace('Z', '+00:00'))).total_seconds()
            if 0 <= age <= 60:
                hardware = {row['name']: row for row in sample.get('nodes', [])}
            else:
                statuses['hardware'] = 'stale'
        except (KeyError, ValueError, TypeError):
            statuses['hardware'] = 'unavailable'
    for pod in items('pods'):
        spec, state = pod.get('spec', {}), pod.get('status', {})
        containers = state.get('containerStatuses', [])
        metric = pod_metrics.get((pod['metadata'].get('namespace'), pod['metadata']['name']))
        cpu = sum(number(c['usage'].get('cpu', 0)) for c in metric.get('containers', [])) if metric else None
        memory = sum(number(c['usage'].get('memory', 0)) for c in metric.get('containers', [])) if metric else None
        gpu = {}
        for container in spec.get('containers', []):
            limits = container.get('resources', {}).get('limits', {})
            requests = container.get('resources', {}).get('requests', {})
            for key in limits.keys() | requests.keys():
                if 'gpu' in key.lower() or key.startswith('nvidia.com/mig-'):
                    gpu[key] = gpu.get(key, 0) + number(requests.get(key, limits.get(key, 0)))
        reasons = [s.get('state', {}).get('waiting', {}).get('reason') for s in containers]
        pods.append({**identity(pod), 'node': spec.get('nodeName'), 'phase': state.get('phase', 'Unknown'),
                     'reason': next((r for r in reasons if r), None), 'ready': sum(bool(c.get('ready')) for c in containers),
                     'containers': len(spec.get('containers', [])), 'restarts': sum(c.get('restartCount', 0) for c in containers),
                     'cpu_used': cpu, 'memory_used': memory, 'gpu_requests': gpu,
                     'metrics_at': metric.get('timestamp') if metric else None})
    for node in items('nodes'):
        state, meta = node.get('status', {}), node.get('metadata', {})
        info, available = state.get('nodeInfo', {}), state.get('allocatable', {})
        metric = node_metrics.get(meta.get('name'))
        usage = metric.get('usage', {}) if metric else {}
        assigned = [p for p in pods if p['node'] == meta['name'] and p['phase'] not in {'Succeeded','Failed'}]
        gpu = {key: {'allocatable': number(value), 'requested': sum(p['gpu_requests'].get(key, 0) for p in assigned)}
               for key, value in available.items() if 'gpu' in key.lower() or key.startswith('nvidia.com/mig-')}
        nodes.append({**identity(node), 'ready': any(c['type']=='Ready' and c['status']=='True' for c in state.get('conditions', [])),
                      'cpu_model': hardware.get(meta['name'], {}).get('cpu_model'),
                      'devices': hardware.get(meta['name'], {}).get('gpus', []),
                      'unschedulable': node.get('spec', {}).get('unschedulable', False),
                      'cpu_capacity': number(available.get('cpu')), 'cpu_used': number(usage.get('cpu')),
                      'memory_capacity': number(available.get('memory')), 'memory_used': number(usage.get('memory')),
                      'gpu': gpu, 'gpu_model': meta.get('labels', {}).get('nvidia.com/gpu.product'),
                      'pod_count': len(assigned), 'pod_capacity': number(available.get('pods')),
                      'version': info.get('kubeletVersion'), 'os': info.get('osImage'), 'kernel': info.get('kernelVersion'),
                      'runtime': info.get('containerRuntimeVersion'), 'architecture': info.get('architecture'),
                      'environment': 'WSL2' if 'microsoft' in info.get('kernelVersion', '').lower() else 'Linux',
                      'addresses': state.get('addresses', []), 'metrics_at': metric.get('timestamp') if metric else None})
    workloads = []
    for key, kind in [('deployments','Deployment'),('statefulsets','StatefulSet'),('daemonsets','DaemonSet')]:
        for row in items(key):
            status, spec = row.get('status', {}), row.get('spec', {})
            workloads.append({**identity(row), 'kind': kind, 'ready': status.get('numberReady' if key=='daemonsets' else 'readyReplicas', 0),
                              'desired': status.get('desiredNumberScheduled', 0) if key=='daemonsets' else spec.get('replicas', 1)})
    network = []
    for key, kind in [('services','Service'),('ingresses','Ingress'),('gateways','Gateway')]:
        for row in items(key):
            spec, state = row.get('spec', {}), row.get('status', {})
            addresses = state.get('loadBalancer', {}).get('ingress', []) or state.get('addresses', [])
            network.append({**identity(row), 'kind': kind, 'type': spec.get('type', spec.get('gatewayClassName', spec.get('ingressClassName', ''))),
                            'addresses': [a.get('ip') or a.get('hostname') or a.get('value') for a in addresses],
                            'cluster_ip': spec.get('clusterIP'), 'hosts': [r.get('host') for r in spec.get('rules', []) if r.get('host')],
                            'ports': [{'port': p.get('port'), 'protocol': p.get('protocol'), 'node_port': p.get('nodePort')} for p in spec.get('ports', spec.get('listeners', []))]})
    vms = []
    instances = {(v['metadata'].get('namespace'), v['metadata']['name']): v for v in items('vm_instances')}
    for row in items('virtual_machines'):
        instance = instances.get((row['metadata'].get('namespace'), row['metadata']['name']), {})
        domain = row.get('spec', {}).get('template', {}).get('spec', {}).get('domain', {})
        cpu = domain.get('cpu', {})
        vms.append({**identity(row), 'status': row.get('status', {}).get('printableStatus', 'Unknown'),
                    'node': instance.get('status', {}).get('nodeName'),
                    'vcpus': cpu.get('cores', 1)*cpu.get('sockets', 1)*cpu.get('threads', 1),
                    'memory': domain.get('memory', {}).get('guest') or domain.get('resources', {}).get('requests', {}).get('memory')})
    volumes = [{**identity(v), 'phase': v.get('status', {}).get('phase'),
                'capacity': v.get('status', {}).get('capacity', {}).get('storage'),
                'storage_class': v.get('spec', {}).get('storageClassName'), 'access_modes': v.get('spec', {}).get('accessModes', [])} for v in items('volumes')]
    events = [{**identity(e), 'reason': e.get('reason'), 'message': e.get('message'),
               'object': e.get('involvedObject', {}).get('name'), 'time': e.get('lastTimestamp') or e.get('eventTime') or e['metadata'].get('creationTimestamp')} for e in items('events') if e.get('type')=='Warning']
    events.sort(key=lambda e: e['time'] or '', reverse=True)
    required = ['nodes','pods','deployments','services']
    return {'status': 'ok' if all(statuses.get(k)=='ok' for k in required) else 'partial',
            'updated_at': datetime.now(timezone.utc).isoformat(), 'sources': statuses, 'nodes': nodes,
            'pods': pods, 'workloads': workloads, 'network': network, 'virtual_machines': vms,
            'volumes': volumes, 'events': events[:15]}


def cluster_snapshot():
    global _cache, _cache_time
    with _lock:
        key = cache.key("cluster", os.getenv("HARDWARE_CONFIGMAP"))
        shared = cache.get(key)
        if isinstance(shared, dict) and "nodes" in shared:
            return shared
        if _cache is not None and time.monotonic()-_cache_time < 10:
            return _cache
        try:
            config.load_incluster_config()
            with client.ApiClient() as api:
                with ThreadPoolExecutor(max_workers=6) as pool:
                    results = list(pool.map(lambda pair: (pair[0], collect(api, pair[1])), PATHS.items()))
                if os.getenv('HARDWARE_CONFIGMAP'):
                    namespace = os.getenv('POD_NAMESPACE', 'traincloud')
                    name = os.environ['HARDWARE_CONFIGMAP']
                    try:
                        record = api.call_api(f'/api/v1/namespaces/{namespace}/configmaps/{name}', 'GET',
                            response_type='object', auth_settings=['BearerToken'], _return_http_data_only=True, _request_timeout=(3, 5))
                        results.append(('hardware', {'status':'ok', 'items':[json.loads(record['data']['snapshot'])]}))
                    except (ApiException, HTTPError, OSError, KeyError, ValueError):
                        results.append(('hardware', {'status':'unavailable', 'items':[]}))
                _cache = normalize(dict(results))
        except ConfigException:
            _cache = normalize({key: {'status':'unavailable','items':[]} for key in PATHS})
        _cache_time = time.monotonic()
        cache.put(key, _cache, 10)
        return _cache
