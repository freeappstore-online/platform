import { describe, expect, it } from 'vitest';
import { uiRuleLines, uiRuleViewportLabel } from '../packages/cli/src/commands/screencheck.js';
// @ts-expect-error: plain .mjs script
import { parseFindings, renderReport, shardOf } from './fleet-screencheck.mjs';

const phone = { label: 'phone', width: 390, height: 844, touch: true };

describe('fleet-screencheck', () => {
  it('reads the findings screencheck prints', () => {
    const warnings = [
      {
        rule: 'input-font-size' as const,
        selector: 'input.q',
        message: 'field has a font size of 14px',
      },
    ];
    const log = uiRuleLines([
      { viewport: uiRuleViewportLabel(phone, 'default text', '/'), warnings },
      { viewport: uiRuleViewportLabel(phone, 'default text', '/settings'), warnings },
      { viewport: uiRuleViewportLabel(phone, 'Huge text', '/settings'), warnings },
    ])
      .map((line) => `  ✗ ${line}\n`)
      .join('');
    expect(parseFindings(`  ✗ portrait 320×568 scrolls\n${log}`)).toEqual([
      { ...warnings[0], screens: ['/', '/settings'] },
    ]);
  });

  it('puts every app in exactly one shard', () => {
    const apps = [1, 2, 3, 4, 5];
    expect([...shardOf(apps, '1/2'), ...shardOf(apps, '2/2')].sort()).toEqual(apps);
  });

  it('lists one row per app and rule, and the apps it could not check', () => {
    const finding = {
      rule: 'input-font-size',
      selector: 'input',
      message: 'small',
      screens: ['/'],
    };
    const report = renderReport([
      { id: 'a', findings: [finding, finding] },
      { id: 'b', findings: [] },
      { id: 'c', findings: [], error: 'timed out' },
    ]);
    expect(report).toContain('1 of 2 live apps');
    expect(report).toContain('| a | input-font-size | / | input: small (+1 more) |');
    expect(report).toContain('Could not check: c.');
  });
});
