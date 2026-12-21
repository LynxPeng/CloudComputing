"""Finite scalar records and spike-preserving chart series (no torch dependency)."""
import json
import math
from collections import deque

# Unknown numeric trainer metrics remain discoverable with their original names.
METADATA = {
    'loss': ('训练损失', 'loss', '训练日志区间平均损失'),
    'eval_loss': ('验证损失', 'loss', '验证集平均损失'),
    'grad_norm': ('裁剪前梯度 L2 范数', 'gradient', 'Trainer 返回的裁剪前全局梯度范数'),
    'grad_norm_post_clip': ('裁剪后梯度 L2 范数', 'gradient', '优化器更新前、裁剪后梯度'),
    'grad_rms': ('梯度 RMS', 'gradient', '有梯度参数元素的均方根，裁剪后'),
    'grad_abs_max': ('梯度最大绝对值', 'gradient', '裁剪后梯度最大绝对值'),
    'grad_zero_fraction': ('零梯度比例', 'gradient', '有梯度参数元素中零值比例'),
    'grad_nonfinite_fraction': ('非有限梯度比例', 'gradient', '梯度元素中 NaN/Inf 比例'),
    'parameter_norm': ('参数 L2 范数', 'parameter', '更新前可训练参数的 L2 范数'),
    'parameter_rms': ('参数 RMS', 'parameter', '更新前可训练参数的均方根'),
    'learning_rate': ('学习率', 'optimizer', '训练框架日志中的学习率'),
    'learning_rate_used': ('本步学习率', 'optimizer', '当前优化器更新实际使用的首参数组学习率'),
    'step_seconds': ('步耗时', 'performance', '本次优化器步的墙钟时间，包含梯度累积'),
    'tokens_per_second': ('Token 吞吐量', 'performance', '相邻训练日志之间的输入 Token 增量 / 墙钟秒数'),
    'steps_per_second': ('训练步吞吐量', 'performance', '相邻训练日志之间的优化器步增量 / 墙钟秒数'),
    'elapsed_seconds': ('累计耗时', 'performance', '当前 attempt 的墙钟秒数'),
    'num_input_tokens_seen': ('累计输入 Token', 'performance', '训练框架记录的累计输入 Token'),
    'gpu_allocated_bytes': ('当前显存分配', 'resource', '当前进程 PyTorch 已分配显存'),
    'gpu_reserved_bytes': ('当前显存保留', 'resource', '当前进程 PyTorch 缓存分配器保留显存'),
    'gpu_peak_allocated_bytes': ('峰值显存分配', 'resource', '当前 attempt 的 PyTorch 显存分配峰值'),
    'reward': ('总奖励', 'grpo', 'TRL 记录的总奖励'),
    'reward_std': ('奖励标准差', 'grpo', 'TRL 记录的奖励标准差'),
    'kl': ('KL 散度', 'grpo', 'TRL 记录的 KL 指标'),
    'entropy': ('策略熵', 'grpo', 'TRL 记录的策略熵'),
}
RESERVED = {'step', 'event', 'timestamp', 'invalid_metrics', 'epoch'}


def finite_record(row):
    return {key: None if isinstance(value, float) and not math.isfinite(value) else value
            for key, value in row.items()}


def iter_records(path):
    if not path.is_file():
        return
    with path.open(encoding='utf-8') as stream:
        for index, line in enumerate(stream):
            if not line.endswith('\n'):
                break  # Writer has not committed this record yet.
            try:
                row = json.loads(line)
            except (ValueError, TypeError):
                yield index + 1, None
                continue
            yield index + 1, finite_record(row) if isinstance(row, dict) else None


def read_records(path, after=None, limit=500):
    rows = deque(maxlen=limit) if after is None else []
    cursor = after or 0
    for position, row in iter_records(path):
        if after is not None and position <= after:
            continue
        cursor = position
        if row is not None:
            rows.append(row)
        if after is not None and len(rows) >= limit:
            break
    return list(rows), cursor


def downsample(points, maximum):
    if len(points) <= maximum:
        return points
    buckets = (maximum - 2) // 2
    chosen = {0, len(points) - 1}
    for i in range(buckets):
        start = 1 + (len(points) - 2) * i // buckets
        end = 1 + (len(points) - 2) * (i + 1) // buckets
        indices = range(start, end)
        chosen.add(min(indices, key=lambda j: points[j]['value']))
        chosen.add(max(indices, key=lambda j: points[j]['value']))
    return [points[i] for i in sorted(chosen)]


def curve_bundle(records, keys=None, max_points=1000, start_step=None, end_step=None):
    values = {}
    totals = {}
    invalid: dict[str, list[int | float]] = {}
    for row in records:
        step = row.get('step')
        if type(step) not in (int, float) or not math.isfinite(step):
            continue
        if (start_step is not None and step < start_step) or (end_step is not None and step > end_step):
            continue
        raw_invalid = row.get('invalid_metrics')
        if isinstance(raw_invalid, list):
            for metric_key in raw_invalid:
                if not isinstance(metric_key, str) or metric_key in RESERVED:
                    continue
                if keys is not None and metric_key not in keys:
                    continue
                steps = invalid.setdefault(metric_key, [])
                if not steps or steps[-1] != step:
                    steps.append(step)
        for key, value in row.items():
            if key in RESERVED or (keys is not None and key not in keys):
                continue
            if type(value) not in (int, float) or not math.isfinite(value):
                continue
            points = values.setdefault(key, [])
            points.append({'step': step, 'value': value, 'timestamp': row.get('timestamp'),
                           'elapsed_seconds': row.get('elapsed_seconds')})
            summary = totals.setdefault(key, {'count': 0, 'min': value, 'max': value})
            summary.update(count=summary['count'] + 1, latest=value,
                           min=min(summary['min'], value), max=max(summary['max'], value))
            # Bound memory even for a 200k-step run with dozens of metrics.
            # Progressive min/max compaction keeps extrema and endpoints.
            if len(points) > 2 * max_points:
                values[key] = downsample(points, max_points)
    result = {}
    for key, points in values.items():
        label, group, description = METADATA.get(key, (key, 'grpo' if key.startswith(('rewards/', 'completions/', 'clip_ratio/')) else 'other', '训练器原始标量'))
        unit = 'bytes' if key.endswith('_bytes') else 'seconds' if key.endswith('_seconds') else 'ratio' if key.endswith('_fraction') else 'scalar'
        result[key] = {'label': label, 'group': group, 'description': description, 'unit': unit,
                       **totals[key], 'sampled': totals[key]['count'] > max_points,
                       'points': downsample(points, max_points),
                       'invalid_steps': invalid.get(key, [])}
    return result, invalid


def curve_series(records, keys=None, max_points=1000, start_step=None, end_step=None):
    series, _ = curve_bundle(records, keys, max_points, start_step, end_step)
    return series
