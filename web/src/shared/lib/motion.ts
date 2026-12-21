import { useLayoutEffect, useRef } from 'react';

const easing = 'cubic-bezier(0.2, 0, 0, 1)';

export function motionAllowed() {
  return window.matchMedia('(prefers-reduced-motion: no-preference)').matches;
}

// Keep the underline attached to its link. Only measure when the selection changes,
// so resizing, font swaps and horizontal scrolling need no JS listeners.
export function useNavIndicator(active: string | null) {
  const nav = useRef<HTMLElement>(null);
  const previous = useRef<HTMLElement | null>(null);
  const animation = useRef<Animation | null>(null);

  useLayoutEffect(() => {
    const next = nav.current?.querySelector<HTMLElement>('[aria-current="page"] .nav-indicator') ?? null;
    const last = previous.current;
    previous.current = next;
    if (!last || !next || last === next || !motionAllowed()) return;

    // Read the current visual position before interrupting a previous slide.
    const from = last.getBoundingClientRect();
    animation.current?.cancel();
    const to = next.getBoundingClientRect();
    if (!from.width || !to.width) return;
    animation.current = next.animate(
      [{ transform: `translateX(${from.left - to.left}px) scaleX(${from.width / to.width})` }, { transform: 'none' }],
      { duration: 210, easing },
    );
  }, [active]);
  return nav;
}

// The login panel is centered. Move its contents without stretching the type,
// and scale only the backing plate when the form or validation message changes.
export function useLoginMotion() {
  const panel = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = panel.current!;
    const background = element.querySelector<HTMLElement>('.login-backdrop')!;
    let top = element.offsetTop;
    let height = element.offsetHeight;
    let width = element.offsetWidth;
    let move: Animation | undefined;
    let resize: Animation | undefined;
    const observer = new ResizeObserver(() => {
      const nextHeight = element.offsetHeight;
      const nextTop = element.offsetTop;
      const nextWidth = element.offsetWidth;
      // Continue from the visible position if the user reverses mid-transition.
      if (move?.playState === 'running' && nextHeight > 0) {
        const rect = background.getBoundingClientRect();
        top += rect.top - nextTop - window.scrollY;
        height *= rect.height / nextHeight;
      }
      move?.cancel();
      resize?.cancel();
      if (nextWidth === width && nextHeight > 0 && Math.abs(height - nextHeight) > 2 && motionAllowed()) {
        const timing = { duration: 230, easing };
        const start: Keyframe = { transform: `translateY(${top - nextTop}px)` };
        const end: Keyframe = { transform: 'none' };
        if (nextHeight > height) {
          // Reveal new fields inside the expanding panel, never over the grid.
          start.clipPath = `inset(0 0 ${nextHeight - height}px)`;
          end.clipPath = 'inset(0)';
        }
        move = element.animate([start, end], timing);
        resize = background.animate(
          [{ transform: `scaleY(${height / nextHeight})` }, { transform: 'none' }],
          timing,
        );
      }
      top = nextTop;
      height = nextHeight;
      width = nextWidth;
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      move?.cancel();
      resize?.cancel();
    };
  }, []);
  return panel;
}
