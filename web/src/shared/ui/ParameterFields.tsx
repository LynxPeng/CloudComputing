import { useId } from 'react';
import { Segmented, Slider, Switch } from 'antd';
import './parameterFields.css';

type RangeProps = {
  label: string;
  value: string | number;
  fallback?: number;
  min: number;
  max: number;
  step?: number;
  // A coarse drag increment must not restrict a more precise typed value.
  dragStep?: number;
  dragMin?: number;
  dragMax?: number;
  percent?: boolean;
  required?: boolean;
  error?: string;
  onChange: (value: string) => void;
};

export function RangeField({
  label, value, fallback, min, max, step, dragStep = step ?? 1,
  dragMin = min, dragMax = max, percent, required, error, onChange,
}: RangeProps) {
  const id = useId();
  const current = value === '' ? fallback : Number(value);
  const position = current != null && Number.isFinite(current) ? current : dragMin;
  const format = (n: number) => percent ? Number((n * 100).toFixed(3)) + '%' : String(n);
  return (
    <div className="form-field range-field">
      <label htmlFor={id}>{label}</label>
      <div className="range-row">
        {dragMax > dragMin && <Slider
          ariaLabelForHandle={label + '滑动调节'}
          ariaValueTextFormatterForHandle={format}
          min={dragMin}
          max={dragMax}
          step={dragStep}
          value={Math.min(dragMax, Math.max(dragMin, position))}
          tooltip={{ formatter: n => n == null ? '' : format(n) }}
          onChange={n => onChange(String(n))}
        />}
        <input id={id} type="number" required={required} min={min} max={max} step={step ?? 'any'}
          ref={input => input?.setCustomValidity(error ?? '')}
          aria-invalid={error ? true : undefined} aria-describedby={error ? id + '-error' : undefined}
          placeholder={fallback == null ? undefined : String(fallback)}
          value={value} onChange={event => onChange(event.target.value)} />
      </div>
      {error && <span id={id + '-error'} className="text-xs tone-danger">{error}</span>}
    </div>
  );
}

export function ChoiceField({ label, value, options, onChange }: {
  label: string;
  value: string;
  options: Record<string, string>;
  onChange: (value: string) => void;
}) {
  const name = useId();
  return <div className="choice-field">
    <span>{label}</span>
    <Segmented<string> block name={name} aria-label={label} value={value} onChange={onChange}
      options={Object.entries(options).map(([key, text]) => ({ value: key, label: text }))} />
  </div>;
}

export function ToggleField({ label, checked, onChange }: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return <label className="toggle-field">
    {label}
    <Switch checked={checked} aria-label={label} onChange={onChange} checkedChildren="开" unCheckedChildren="关" />
  </label>;
}
