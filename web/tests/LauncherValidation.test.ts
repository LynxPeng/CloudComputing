import { expect, it } from 'vitest';
import { grpoBudgetError, invalidSplit } from '@/features/launcher/validation';

it('requires usable GRPO rewards with numeric weights', () => {
  const reward = { type: 'unique_characters' };
  for (const rewards of [undefined, [], Array(9).fill(reward), [{ ...reward, weight: 0 }],
    [{ ...reward, weight: '1' }], [{ ...reward, weight: Infinity }],
    [{ type: 'exact_match', target_field: ' ' }], [{ type: 'python' }]]) {
    expect(grpoBudgetError({ rewards })).toBeTruthy();
  }
  expect(grpoBudgetError({ rewards: [reward, { ...reward, weight: 0 }] })).toBe('');
});

it('keeps a training split and rejects implicit coercions', () => {
  expect(invalidSplit('prepare-data', {})).toBe(false);
  for (const validation_fraction of [null, '0', true, -1, 0.9, NaN]) {
    expect(invalidSplit('prepare-data', { validation_fraction })).toBe(true);
  }
});
