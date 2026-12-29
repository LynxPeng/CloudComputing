import { useId, useLayoutEffect, useRef } from 'react';
import { taskParameters } from '@/shared/domain/queue';
import { credits, hourlyCost, type Rates } from '@/shared/domain/resources';
import { stageMeta } from '@/shared/domain/stages';
import { ASSET_FORMAT_META, STATUS_META, type QueueTask } from '@/shared/domain/types';

const width = 196;
const height = 94;
const gutter = 64;
const pitch = height + 16;

function layout(tasks: QueueTask[]) {
  const columns: QueueTask[][] = [];
  for (const task of tasks) (columns[task.layer] ??= []).push(task);
  const rows = columns.reduce((n,col) => Math.max(n,col.length), 1);
  const points = new Map<string, {x:number; y:number}>();
  // Keep joins close to their inputs, even when unrelated tasks fill a large column.
  columns.forEach((col, i) => {
    const desired = col.map((task, j) => {
      const upstream = parents(task).map(id => points.get(id)?.y).filter(y => y !== undefined);
      const y = upstream.length ? upstream.reduce((sum,n) => sum+n, 0) / upstream.length : 32 + j*pitch;
      return {task, y};
    }).sort((a,b) => a.y-b.y);
    let bottom = 32;
    desired.forEach(({task,y},j) => {
      const top = Math.max(bottom,Math.min(y, 32 + (rows - col.length + j)*pitch));
      points.set(task.id,{ x:14 + i*(width + gutter), y:top });
      bottom = top + pitch;
    });
  });
  return { points, w: columns.length * (width + gutter) - gutter + 28, h: rows * pitch + 32 };
}

function parents(t: QueueTask) {
  return [...new Set(Object.values(t.input_tasks))];
}

function output(t: QueueTask) {
  return ASSET_FORMAT_META[t.virtual_output.format].label;
}

function container(t: QueueTask) {
  const r = t.resources;
  return `${t.config.workers === 2 ? '双机 × ' : ''}${r.cpu_cores} 核 · ${r.memory_mib / 1024} GiB${r.gpu_resource ? ' · GPU' : ''}`;
}

type Props = {
  tasks: QueueTask[];
  selected?: string;
  graph: boolean;
  onSelect: (taskId: string) => void;
  rates?: Rates;
  draft: boolean;
};

function DependencyGraph({tasks, selected, onSelect}: Props) {
  const id = useId();
  const {points,w,h} = layout(tasks);
  const edges = tasks.flatMap(t => parents(t)
    .sort((a,b) => points.get(a)!.y - points.get(b)!.y)
    .map((parent,index,sources) => {
    const from = points.get(parent)!;
    const to = points.get(t.id)!;
    const x = from.x + width, y = from.y + height/2;
    const endY = to.y + height/2 + 18 * (index - (sources.length-1)/2);
    // Long edges travel outside intermediate columns so they cannot cross a task label.
    const d = to.x - x > gutter
      ? `M${x} ${y} h14 Q${x+22} ${y} ${x+22} ${y-8} V24 q0 -8 8 -8 H${to.x-30} q8 0 8 8 V${endY-8} q0 8 8 8 H${to.x-3}`
      : `M${x} ${y} C${x+32} ${y} ${to.x-32} ${endY} ${to.x-3} ${endY}`;
    return {parent, child:t.id, d, active:parent === selected || t.id === selected};
  }));
  return (
    <div className="dag-canvas" style={{width:w, height:h}}>
      <svg width={w} height={h} aria-hidden="true">
        <defs>{['#8196aa','var(--accent)'].map((color,i) =>
          <marker key={i} id={id+i} markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
            <path d="M0 0 L6 3 L0 6 Z" fill={color}/>
          </marker>)}</defs>
        {edges.sort((a,b) => Number(a.active)-Number(b.active)).map(({child,parent,d,active}) => (
          <path key={parent+child} data-edge={parent+'-'+child} d={d} fill="none"
            stroke={active ? 'var(--accent)' : '#8196aa'} strokeWidth={active ? 2 : 1.3}
            markerEnd={`url(#${id}${active ? 1 : 0})`}/>
        ))}
      </svg>
      {tasks.map(task => {
        const {x,y} = points.get(task.id)!;
        const st = STATUS_META[task.status];
        return (
          <button key={task.id} type="button" aria-pressed={task.id === selected}
            style={{left:x, top:y, width, height}} className={task.id === selected ? 'selected' : ''}
            onClick={() => onSelect(task.id)}>
            <strong>#{task.position+1} · {stageMeta(task.stage).label}</strong>
            <span title={taskParameters(task)}>{taskParameters(task).split(' · ').slice(0,2).join(' · ') || container(task)}</span>
            <span><i className={'node-dot dot-'+st.tone} />{st.label} · {output(task)}</span>
          </button>
        );
      })}
    </div>
  );
}

export function QueueTasks(props: Props) {
  const {tasks, selected, graph, onSelect, rates, draft} = props;
  const scroll = useRef<HTMLElement>(null);
  const numbers = new Map(tasks.map(t => [t.id, t.position+1]));
  useLayoutEffect(() => {
    const viewport = scroll.current;
    const node = viewport?.querySelector<HTMLElement>('.selected');
    if (!viewport || !node) return;
    const rect = node.getBoundingClientRect(), box = viewport.getBoundingClientRect();
    if (rect.top < box.top+32 || rect.bottom > box.bottom) viewport.scrollTop += rect.top-box.top - (box.height-rect.height)/2;
    if (graph && (rect.left < box.left || rect.right > box.right))
      viewport.scrollLeft += rect.left-box.left - (box.width-rect.width)/2;
  }, [selected,graph]);
  return (
    <nav ref={scroll} className={'queue-table-scroll'+(graph ? ' dag-scroll' : '')} aria-label="实验队列任务">
      {graph ? <DependencyGraph {...props} /> : (
        <table className="queue-table">
          <thead><tr><th>任务</th><th>依赖</th><th>每个容器</th>{draft && <th>积分 / 小时</th>}
            <th>{draft ? '虚拟结果' : '产出类型'}</th><th>状态</th></tr></thead>
          <tbody>{tasks.map(task => {
            const r = task.resources;
            const cost = rates ? hourlyCost(r, rates, !!r.gpu_resource, task.config.workers === 2 ? 2 : 1) : null;
            const st = STATUS_META[task.status];
            return (
              <tr key={task.id} className={task.id === selected ? 'selected' : ''} onClick={() => onSelect(task.id)}>
                <td><button type="button" aria-pressed={task.id === selected}>
                  #{task.position+1} · {stageMeta(task.stage).label}
                </button>{taskParameters(task) && <small>{taskParameters(task)}</small>}</td>
                <td className="queue-parents">{parents(task).map(p => '#'+numbers.get(p)).join(' · ') || '无'}</td>
                <td className="queue-container">{container(task)}{r && <small>磁盘 {r.disk_mib / 1024} GiB</small>}</td>
                {draft && <td className="queue-hourly">{cost ? credits(cost.total) : '—'}</td>}
                <td className="queue-result">{output(task)}</td>
                <td className="queue-state"><i className={'node-dot dot-'+st.tone} />{st.label}</td>
              </tr>
            );
          })}</tbody>
        </table>
      )}
    </nav>
  );
}
