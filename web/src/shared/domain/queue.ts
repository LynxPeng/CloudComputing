import { methodLabels } from './fieldLabels';
import { metricLabels } from './evaluation';
import { stageMeta } from './stages';
import type { QueueTask } from './types';

export function taskParameters(task: QueueTask) {
  const config = task.config;
  const fields = [['learning_rate','学习率'], ['batch_size','批量'], ['gradient_accumulation','累积'],
    ['weight_decay','衰减'], ['seed','种子']];
  const values = fields.flatMap(([key,label]) => config[key] != null ? [label + ' ' + config[key]] : []);
  if (config.training_method) values.push(methodLabels[String(config.training_method)] ?? String(config.training_method));
  if (config.metric) values.push(metricLabels[String(config.metric)] ?? String(config.metric));
  return values.join(' · ');
}

export function queueTaskLabel(task: QueueTask) {
  return ['#' + (task.position + 1), stageMeta(task.stage).label, taskParameters(task)].filter(Boolean).join(' · ');
}
