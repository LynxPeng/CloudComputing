import { useState } from 'react';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test } from 'vitest';
import { SelectField } from '@/shared/ui/SelectField';
import { renderWithProviders } from './testUtils';

function DemoSelect() {
  const [val, setVal] = useState('');
  return (
    <label>
      <span>数据集</span>
      <SelectField value={val} onChange={setVal}>
        <option value="">请选择数据集…</option>
        <optgroup label="官方示例">
          <option value="ex-1">Tiny Shakespeare</option>
        </optgroup>
        <optgroup label="空分组不应显示">{[]}</optgroup>
        <optgroup label="已登记资产">
          <option value="ver-1">SFT 清洗集 v1</option>
          <option value="ver-disabled" disabled>不可选版本</option>
        </optgroup>
      </SelectField>
    </label>
  );
}

describe('SelectField', () => {
  test('opens custom listbox, hides empty groups, supports click and keyboard selection', async () => {
    const user = userEvent.setup();
    renderWithProviders(<DemoSelect />);

    const trigger = screen.getByRole('combobox', { name: '数据集' });
    expect(trigger).toHaveTextContent('请选择数据集…');
    expect(screen.queryByRole('listbox')).toBeNull();

    await user.click(trigger);
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    expect(screen.getByText('官方示例')).toBeVisible();
    expect(screen.queryByText('空分组不应显示')).toBeNull();

    await user.click(screen.getByRole('option', { name: 'SFT 清洗集 v1' }));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(trigger).toHaveTextContent('SFT 清洗集 v1');
    expect(trigger).toHaveAttribute('data-value', 'ver-1');

    // Keyboard navigation: reopen, ArrowUp to Tiny Shakespeare, Enter to confirm
    await user.keyboard('{Enter}');
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    await user.keyboard('{ArrowUp}{Enter}');
    expect(trigger).toHaveTextContent('Tiny Shakespeare');
    expect(trigger).toHaveAttribute('data-value', 'ex-1');
  });
});
