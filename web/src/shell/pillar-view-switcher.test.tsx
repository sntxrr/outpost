import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PillarViewSwitcher, resolvePillarViewSelection } from './pillar-frame';

describe('PillarViewSwitcher', () => {
  const options = [
    { id: 'day', label: 'Day' },
    { id: 'week', label: 'Week' },
    { id: 'month', label: 'Month' },
  ] as const;

  it('marks only the active option aria-pressed="true" when value is provided', () => {
    const html = renderToStaticMarkup(
      <PillarViewSwitcher
        label="Calendar view"
        options={options}
        value="week"
        onChange={() => {}}
      />,
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(2);
  });

  it('clears aria-pressed on every option when value is omitted', () => {
    const html = renderToStaticMarkup(
      <PillarViewSwitcher
        label="Calendar view"
        options={options}
        value={undefined}
        onChange={() => {}}
      />,
    );
    expect(html).not.toContain('aria-pressed="true"');
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(3);
  });

  it('invokes onChange on re-selection by default and allows opting out', () => {
    expect(resolvePillarViewSelection('week', 'week')).toBe('week');
    expect(resolvePillarViewSelection('week', 'week', false)).toBeNull();
    expect(resolvePillarViewSelection('day', 'week', false)).toBe('day');
    expect(resolvePillarViewSelection('week', undefined, false)).toBe('week');
    expect(resolvePillarViewSelection('week', 'week', true)).toBe('week');
  });
});
