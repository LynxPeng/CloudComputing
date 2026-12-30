import {
  Children,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import './selectField.css';

type ParsedOption = {
  value: string;
  label: string;
  disabled: boolean;
  group?: string;
};

type ParsedSection = {
  label?: string;
  items: ParsedOption[];
};

function textOf(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children);
  return '';
}

function parseChildren(children: ReactNode): ParsedSection[] {
  const sections: ParsedSection[] = [];
  let loose: ParsedOption[] = [];

  const flushLoose = () => {
    if (loose.length > 0) {
      sections.push({ items: loose });
      loose = [];
    }
  };

  const visit = (node: ReactNode) => {
    Children.forEach(node, (child) => {
      if (!isValidElement(child)) return;
      const el = child as ReactElement<Record<string, unknown>>;
      if (el.type === 'option') {
        const label = textOf(el.props.children as ReactNode).trim();
        const rawVal = el.props.value;
        const value = rawVal !== undefined ? String(rawVal) : label;
        loose.push({ value, label, disabled: Boolean(el.props.disabled) });
      } else if (el.type === 'optgroup') {
        const groupLabel = String(el.props.label ?? '');
        const groupDisabled = Boolean(el.props.disabled);
        const groupItems: ParsedOption[] = [];
        Children.forEach(el.props.children as ReactNode, (opt) => {
          if (!isValidElement(opt)) return;
          const optEl = opt as ReactElement<Record<string, unknown>>;
          if (optEl.type !== 'option') return;
          const label = textOf(optEl.props.children as ReactNode).trim();
          const rawVal = optEl.props.value;
          const value = rawVal !== undefined ? String(rawVal) : label;
          groupItems.push({
            value,
            label,
            disabled: groupDisabled || Boolean(optEl.props.disabled),
            group: groupLabel,
          });
        });
        // Omit empty <optgroup> sections so users never see an orphaned group heading.
        if (groupItems.length > 0) {
          flushLoose();
          sections.push({ label: groupLabel, items: groupItems });
        }
      } else if (el.props && 'children' in el.props) {
        visit(el.props.children as ReactNode);
      }
    });
  };

  visit(children);
  flushLoose();
  return sections;
}

export function SelectField({
  value,
  onChange,
  disabled = false,
  required = false,
  id,
  className,
  'aria-label': ariaLabel,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  required?: boolean;
  id?: string;
  className?: string;
  'aria-label'?: string;
  children: ReactNode;
}) {
  const listboxId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [highlighted, setHighlighted] = useState(-1);
  const [coords, setCoords] = useState<{ top: number; left: number; width: number; maxHeight: number; above: boolean } | null>(null);

  const sections = useMemo(() => parseChildren(children), [children]);
  const flatOptions = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const selectedOption = useMemo(
    () => flatOptions.find((opt) => opt.value === value) ?? flatOptions[0],
    [flatOptions, value],
  );
  const isPlaceholder = value === '' || Boolean(selectedOption?.disabled);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const gap = 6;
    const spaceBelow = window.innerHeight - rect.bottom - gap - 12;
    const spaceAbove = rect.top - gap - 12;
    const preferAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(288, preferAbove ? spaceAbove : spaceBelow));
    setCoords({
      top: preferAbove ? rect.top - gap : rect.bottom + gap,
      left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 220) - 8)),
      width: Math.max(rect.width, 180),
      maxHeight,
      above: preferAbove,
    });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition, flatOptions.length]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onScrollOrResize = (event: Event) => {
      if (event.type === 'scroll' && menuRef.current?.contains(event.target as Node)) return;
      updatePosition();
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('resize', onScrollOrResize);
    window.addEventListener('scroll', onScrollOrResize, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('resize', onScrollOrResize);
      window.removeEventListener('scroll', onScrollOrResize, true);
    };
  }, [open, updatePosition]);

  const findEnabledIndex = useCallback(
    (start: number, step: 1 | -1) => {
      const len = flatOptions.length;
      if (!len) return -1;
      for (let i = 0; i < len; i += 1) {
        const idx = (start + step * i + len) % len;
        if (!flatOptions[idx].disabled) return idx;
      }
      return -1;
    },
    [flatOptions],
  );

  const openMenu = useCallback(() => {
    if (disabled) return;
    const currentIdx = flatOptions.findIndex((o) => o.value === value && !o.disabled);
    setHighlighted(currentIdx >= 0 ? currentIdx : findEnabledIndex(0, 1));
    setOpen(true);
  }, [disabled, flatOptions, value, findEnabledIndex]);

  const selectOption = useCallback(
    (opt: ParsedOption) => {
      if (opt.disabled) return;
      setOpen(false);
      if (opt.value !== value) {
        onChange(opt.value);
      }
      triggerRef.current?.focus();
    },
    [onChange, value],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (!open) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openMenu();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      setHighlighted((curr) => findEnabledIndex(curr + 1, 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setHighlighted((curr) => findEnabledIndex(curr - 1, -1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setHighlighted(findEnabledIndex(0, 1));
    } else if (event.key === 'End') {
      event.preventDefault();
      setHighlighted(findEnabledIndex(flatOptions.length - 1, -1));
    } else if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (highlighted >= 0 && flatOptions[highlighted]) {
        selectOption(flatOptions[highlighted]);
      } else {
        setOpen(false);
      }
    } else if (event.key === 'Tab') {
      setOpen(false);
    }
  };

  let optionCursor = 0;
  const hasSelectableChoices = flatOptions.some((o) => !o.disabled && o.value !== '');

  return (
    <span className={`tc-select${open ? ' is-open' : ''}${disabled ? ' is-disabled' : ''}${className ? ' ' + className : ''}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        data-value={value}
        aria-label={ariaLabel}
        aria-required={required || undefined}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listboxId : undefined}
        disabled={disabled}
        className={`tc-select-trigger${isPlaceholder ? ' is-placeholder' : ''}`}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={handleKeyDown}
      >
        <span className="tc-select-value">{selectedOption?.label ?? '请选择…'}</span>
        <svg className="tc-select-chevron" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <path
            fill="currentColor"
            d="M2.2 4.3a.6.6 0 0 1 .85 0L6 7.25l2.95-2.95a.6.6 0 1 1 .85.85l-3.38 3.38a.6.6 0 0 1-.84 0L2.2 5.15a.6.6 0 0 1 0-.85Z"
          />
        </svg>
      </button>

      {open &&
        coords &&
        createPortal(
          <div
            ref={menuRef}
            id={listboxId}
            role="listbox"
            aria-label={ariaLabel}
            className={`tc-select-menu${coords.above ? ' is-above' : ''}`}
            style={{
              top: coords.top,
              left: coords.left,
              width: coords.width,
              maxHeight: coords.maxHeight,
            }}
          >
            {sections.map((section, sIdx) => (
              <div key={section.label ?? `s-${sIdx}`} className="tc-select-section">
                {section.label && <div className="tc-select-group-label">{section.label}</div>}
                {section.items.map((opt) => {
                  const idx = optionCursor++;
                  const isSelected = opt.value === value;
                  const isActive = idx === highlighted;
                  return (
                    <div
                      key={`${opt.group ?? ''}:${opt.value}:${idx}`}
                      role="option"
                      aria-selected={isSelected}
                      aria-disabled={opt.disabled || undefined}
                      className={`tc-select-option${isSelected ? ' is-selected' : ''}${isActive ? ' is-highlighted' : ''}${opt.disabled ? ' is-disabled' : ''}`}
                      onMouseEnter={() => {
                        if (!opt.disabled) setHighlighted(idx);
                      }}
                      onMouseDown={(e) => {
                        e.preventDefault();
                        selectOption(opt);
                      }}
                    >
                      <span className="tc-select-option-label">{opt.label}</span>
                      {isSelected && (
                        <svg className="tc-select-check" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true">
                          <path
                            fill="currentColor"
                            d="M13.53 4.47a.75.75 0 0 1 0 1.06l-6.5 6.5a.75.75 0 0 1-1.06 0l-3-3a.75.75 0 1 1 1.06-1.06L6.5 10.44l5.97-5.97a.75.75 0 0 1 1.06 0Z"
                          />
                        </svg>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
            {!hasSelectableChoices && (
              <div className="tc-select-empty">暂无更多可选项</div>
            )}
          </div>,
          document.body,
        )}
    </span>
  );
}
