import React from 'react';
import { stageMeta, type ContainerProfile, type Stage } from '../types';

function cpu(value: string) {
  return (value.endsWith('m') ? Number(value.slice(0, -1)) / 1000 : value) + ' 核';
}

function memory(value: string) {
  return value.replace(/(Mi|Gi)$/, ' $1B');
}

function device(profile: ContainerProfile) {
  return profile.gpu_resource ? 'GPU 额度 × 1' : '仅 CPU';
}

function Resources({ profile }: { profile: ContainerProfile }) {
  return (
    <>
      <span>CPU 请求 {cpu(profile.cpu_request)}，{profile.cpu_limit ? '上限 ' + cpu(profile.cpu_limit) : '未设上限'}</span>
      <span>
        {profile.memory_request === profile.memory_limit
          ? '内存请求及上限 ' + memory(profile.memory_limit)
          : '内存请求 ' + memory(profile.memory_request) + '，上限 ' + memory(profile.memory_limit)}
      </span>
    </>
  );
}

export function ProfileSummary({ profile }: { profile: ContainerProfile }) {
  return (
    <div className="profile-summary">
      <strong>容器配置 · {profile.name}（{device(profile)}）</strong>
      <Resources profile={profile} />
    </div>
  );
}

export function ContainerProfiles({ stage, options, value, onChange }: {
  stage: Stage;
  options: ContainerProfile[];
  value: string;
  onChange: (id: string) => void;
}) {
  if (!options.length) return <div className="alert alert-warn">当前阶段暂无可用容器配置</div>;
  return (
    <fieldset className="container-profiles" aria-label={stageMeta(stage).label + '容器配置'}>
      <legend>容器配置 <span className="muted">{device(options[0])}</span></legend>
      {options.map((profile) => (
        <label key={profile.id}>
          <strong>
            <input type="radio" name={'container-' + stage} checked={value === profile.id}
              value={profile.id} onChange={() => onChange(profile.id)} />
            {profile.name}
          </strong>
          <Resources profile={profile} />
        </label>
      ))}
    </fieldset>
  );
}
