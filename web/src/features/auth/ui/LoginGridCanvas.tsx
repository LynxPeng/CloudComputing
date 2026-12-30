import { useEffect, useRef } from 'react';
import { motionAllowed } from '@/shared/lib/motion';

const TILE = 120;
const CELL = 24;

type CellGlow = {
  gx: number;
  gy: number;
  born: number;
  life: number;
  peak: number;
  color: string;
};

type GridPulse = {
  axis: 'h' | 'v';
  line: number;
  pos: number;
  dir: 1 | -1;
  speed: number;
  length: number;
  born: number;
  life: number;
  color: string;
};

const CELL_COLORS = [
  '24, 132, 223',  // #1884DF (brand light blue)
  '24, 132, 223',
  '8, 106, 193',   // #086AC1 (brand deep blue)
  '100, 116, 139', // neutral slate gray
  '100, 116, 139',
];

const PULSE_COLORS = [
  '24, 132, 223',
  '24, 132, 223',
  '8, 106, 193',
  '230, 164, 57', // #E6A439 subtle warm signal
  '224, 61, 74',  // #E03D4A subtle red signal
];

function mod(n: number, m: number) {
  return ((n % m) + m) % m;
}

export function LoginGridCanvas() {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !motionAllowed() || navigator.userAgent.includes('jsdom')) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let width = 0;
    let height = 0;
    let dpr = 1;
    let originX = 0;
    let originY = 0;
    let raf = 0;
    let hidden = document.hidden;

    const pointer = { x: -9999, y: -9999, active: false };
    const hoveredCells = new Map<string, { gx: number; gy: number; alpha: number }>();
    const cells: CellGlow[] = [];
    const pulses: GridPulse[] = [];

    const resize = () => {
      const parent = canvas.parentElement;
      if (!parent) return;
      width = parent.clientWidth;
      height = parent.clientHeight;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(width * dpr));
      canvas.height = Math.max(1, Math.floor(height * dpr));
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      // Match CSS `background: url(login-grid.svg) center repeat` (120x120 tile centered).
      originX = mod(width / 2 - TILE / 2, TILE);
      originY = mod(height / 2 - TILE / 2, TILE);
    };

    const inCenterCardZone = (x: number, y: number) => {
      const dx = Math.abs(x - width / 2);
      const dy = Math.abs(y - height / 2);
      return dx < 245 && dy < 235;
    };

    const spawnCell = (now: number) => {
      const cols = Math.ceil(width / CELL) + 2;
      const rows = Math.ceil(height / CELL) + 2;
      for (let tries = 0; tries < 8; tries += 1) {
        const gx = Math.floor(Math.random() * cols) - 1;
        const gy = Math.floor(Math.random() * rows) - 1;
        const x = originX - TILE + gx * CELL;
        const y = originY - TILE + gy * CELL;
        if (x < -CELL || x > width || y < -CELL || y > height) continue;
        if (inCenterCardZone(x + CELL / 2, y + CELL / 2)) continue;
        cells.push({
          gx,
          gy,
          born: now,
          life: 2600 + Math.random() * 2600,
          peak: 0.055 + Math.random() * 0.065,
          color: CELL_COLORS[Math.floor(Math.random() * CELL_COLORS.length)],
        });
        return;
      }
    };

    const spawnPulse = (now: number) => {
      const axis: 'h' | 'v' = Math.random() < 0.55 ? 'h' : 'v';
      const dir: 1 | -1 = Math.random() < 0.5 ? 1 : -1;
      const span = axis === 'h' ? width : height;
      const cross = axis === 'h' ? height : width;
      const crossOrigin = axis === 'h' ? originY : originX;
      const lineCount = Math.max(1, Math.floor((cross - crossOrigin) / TILE) + 1);
      const lineIndex = Math.floor(Math.random() * lineCount);
      const line = crossOrigin + lineIndex * TILE + 0.5;
      if (line < 0 || line > cross) return;

      const speed = 52 + Math.random() * 44; // px/sec, calm and deliberate
      const length = 54 + Math.random() * 58;
      const startPos = dir === 1 ? -length : span + length;
      const travel = span + length * 2;
      pulses.push({
        axis,
        line,
        pos: startPos,
        dir,
        speed,
        length,
        born: now,
        life: (travel / speed) * 1000,
        color: PULSE_COLORS[Math.floor(Math.random() * PULSE_COLORS.length)],
      });
    };

    resize();
    const startNow = performance.now();
    for (let i = 0; i < 10; i += 1) {
      spawnCell(startNow - Math.random() * 2400);
    }
    for (let i = 0; i < 3; i += 1) {
      spawnPulse(startNow - Math.random() * 3500);
    }

    let lastCellSpawn = startNow;
    let lastPulseSpawn = startNow;

    const onPointerMove = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      pointer.x = event.clientX - rect.left;
      pointer.y = event.clientY - rect.top;
      pointer.active = true;
      if (!inCenterCardZone(pointer.x, pointer.y)) {
        const gx = Math.floor((pointer.x - (originX - TILE)) / CELL);
        const gy = Math.floor((pointer.y - (originY - TILE)) / CELL);
        const key = `${gx}:${gy}`;
        hoveredCells.set(key, { gx, gy, alpha: 0.14 });
      }
    };

    const onPointerLeave = () => {
      pointer.active = false;
    };

    const onVisibility = () => {
      hidden = document.hidden;
      if (!hidden && !raf) raf = requestAnimationFrame(draw);
    };

    let prevFrame = startNow;
    const draw = (now: number) => {
      if (hidden) {
        raf = 0;
        return;
      }
      const dt = Math.min(64, Math.max(0, now - prevFrame)) / 1000;
      prevFrame = now;

      ctx.clearRect(0, 0, width, height);

      // Periodic calm spawning
      if (now - lastCellSpawn > 520 && cells.length < 16) {
        spawnCell(now);
        lastCellSpawn = now;
      }
      if (now - lastPulseSpawn > 1900 && pulses.length < 5) {
        spawnPulse(now);
        lastPulseSpawn = now;
      }

      // 1. Subtle breathing grid cells
      for (let i = cells.length - 1; i >= 0; i -= 1) {
        const c = cells[i];
        const t = (now - c.born) / c.life;
        if (t >= 1) {
          cells.splice(i, 1);
          continue;
        }
        const alpha = Math.sin(t * Math.PI) * c.peak;
        const x = originX - TILE + c.gx * CELL;
        const y = originY - TILE + c.gy * CELL;
        ctx.fillStyle = `rgba(${c.color}, ${alpha.toFixed(4)})`;
        ctx.fillRect(x + 1, y + 1, CELL - 1, CELL - 1);
      }

      // 2. Cursor-touched cell trail (gentle decay)
      for (const [key, item] of hoveredCells) {
        item.alpha -= dt * 0.16;
        if (item.alpha <= 0.004) {
          hoveredCells.delete(key);
          continue;
        }
        const x = originX - TILE + item.gx * CELL;
        const y = originY - TILE + item.gy * CELL;
        ctx.fillStyle = `rgba(24, 132, 223, ${item.alpha.toFixed(4)})`;
        ctx.fillRect(x + 1, y + 1, CELL - 1, CELL - 1);
      }

      // 3. Crisp signal pulses gliding strictly along the 120px major grid lines
      for (let i = pulses.length - 1; i >= 0; i -= 1) {
        const p = pulses[i];
        const elapsed = (now - p.born) / 1000;
        if (elapsed * 1000 >= p.life) {
          pulses.splice(i, 1);
          continue;
        }
        const head = p.pos + p.dir * p.speed * elapsed;
        const tail = head - p.dir * p.length;

        ctx.save();
        ctx.lineWidth = 1.5;
        ctx.lineCap = 'round';
        const grad = p.axis === 'h'
          ? ctx.createLinearGradient(tail, p.line, head, p.line)
          : ctx.createLinearGradient(p.line, tail, p.line, head);
        grad.addColorStop(0, `rgba(${p.color}, 0)`);
        grad.addColorStop(0.7, `rgba(${p.color}, 0.28)`);
        grad.addColorStop(1, `rgba(${p.color}, 0.52)`);
        ctx.strokeStyle = grad;
        ctx.beginPath();
        if (p.axis === 'h') {
          ctx.moveTo(tail, p.line);
          ctx.lineTo(head, p.line);
        } else {
          ctx.moveTo(p.line, tail);
          ctx.lineTo(p.line, head);
        }
        ctx.stroke();

        // Tiny sharp head dot
        ctx.fillStyle = `rgba(${p.color}, 0.7)`;
        ctx.beginPath();
        if (p.axis === 'h') {
          ctx.arc(head, p.line, 1.8, 0, Math.PI * 2);
        } else {
          ctx.arc(p.line, head, 1.8, 0, Math.PI * 2);
        }
        ctx.fill();
        ctx.restore();
      }

      // 4. Subtle proximity glow on nearby major 120px crosshairs (+)
      if (pointer.active) {
        ctx.save();
        ctx.lineWidth = 1.25;
        for (let x = originX; x <= width; x += TILE) {
          for (let y = originY; y <= height; y += TILE) {
            const dist = Math.hypot(x - pointer.x, y - pointer.y);
            if (dist > 170) continue;
            const strength = (1 - dist / 170) * 0.55;
            ctx.strokeStyle = `rgba(24, 132, 223, ${strength.toFixed(3)})`;
            ctx.beginPath();
            ctx.moveTo(x - 4.5, y + 0.5);
            ctx.lineTo(x + 5.5, y + 0.5);
            ctx.moveTo(x + 0.5, y - 4.5);
            ctx.lineTo(x + 0.5, y + 5.5);
            ctx.stroke();
          }
        }
        ctx.restore();
      }

      raf = requestAnimationFrame(draw);
    };

    window.addEventListener('resize', resize);
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerleave', onPointerLeave);
    document.addEventListener('visibilitychange', onVisibility);
    raf = requestAnimationFrame(draw);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('resize', resize);
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  return <canvas ref={ref} className="login-grid-canvas" aria-hidden="true" />;
}
