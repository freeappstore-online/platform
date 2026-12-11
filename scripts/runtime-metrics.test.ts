import { describe, expect, it } from 'vitest';
import { assessRuntimeAttribution, assessRuntimeIdleDuration } from './runtime/metrics.mjs';

const ids = [
  '11111111111111111111111111111111',
  '22222222222222222222222222222222',
  '33333333333333333333333333333333',
];
const rows = (values: unknown[], field = 'namespaceId') =>
  values.map((value) => ({ dimensions: { [field]: value }, sum: { duration: 1 } }));
describe('runtime billing attribution completeness', () => {
  it('rejects nonempty DO sums covering only two of three used namespaces', () => {
    expect(
      assessRuntimeAttribution({ scope: 'object', rows: rows(ids.slice(0, 2)), resourceIds: ids }),
    ).toMatchObject({ complete: false, missing: [ids[2]], observed: ids.slice(0, 2) });
  });
  it('accepts complete normalized namespace coverage, including KV UUID spelling', () => {
    expect(
      assessRuntimeAttribution({ scope: 'object', rows: rows(ids), resourceIds: ids }).complete,
    ).toBe(true);
    expect(
      assessRuntimeAttribution({
        scope: 'kv',
        rows: rows(['11111111-1111-1111-1111-111111111111']),
        resourceIds: [ids[0]],
      }).complete,
    ).toBe(true);
  });
  it('rejects foreign, unknown, malformed or absent resource identities instead of guessing zero', () => {
    for (const input of [
      rows([...ids, '44444444444444444444444444444444']),
      rows([...ids, '__unknown__']),
      rows([...ids, undefined]),
      rows(['1111-1111111111111111111111111111', ...ids.slice(1)]),
      [],
      null,
    ])
      expect(
        assessRuntimeAttribution({ scope: 'object', rows: input, resourceIds: ids }).complete,
      ).toBe(false);
    expect(
      assessRuntimeAttribution({ scope: 'object', rows: rows(ids), resourceIds: [] }).complete,
    ).toBe(false);
  });
  it('requires both exact isolated Worker names and rejects attribution caveats even with numeric sums', () => {
    const names = ['canary-api', 'canary-mcp'];
    expect(
      assessRuntimeAttribution({
        scope: 'worker',
        rows: rows(names, 'scriptName'),
        resourceIds: names,
      }).complete,
    ).toBe(true);
    expect(
      assessRuntimeAttribution({
        scope: 'worker',
        rows: rows(['__unknown__'], 'scriptName'),
        resourceIds: names,
      }).complete,
    ).toBe(false);
    expect(
      assessRuntimeAttribution({
        scope: 'worker',
        rows: rows(names.slice(0, 1), 'scriptName'),
        resourceIds: names,
      }).complete,
    ).toBe(false);
    expect(
      assessRuntimeAttribution({
        scope: 'worker',
        rows: rows(names, 'scriptName'),
        resourceIds: names,
        attributionCaveat: true,
      }).complete,
    ).toBe(false);
  });
});

describe('runtime idle duration actor evidence', () => {
  const namespaces = [
    { id: ids[0], className: 'RuntimeRelay' },
    { id: ids[1], className: 'FasMcpAgent' },
    { id: ids[2], className: 'RuntimeAdmissions' },
  ];
  const phases = [{ name: 'active' }, { name: 'connected_idle' }, { name: 'while_open_idle' }];
  const periodic = (byPhase: Record<string, unknown>) => ({
    phaseAttributionSupported: true,
    fieldDefinitions: [{ aggregation: 'sum', name: 'duration', description: 'Sum - GB*s' }],
    phases: byPhase,
  });
  it('rejects admission-only idle samples even when the active control includes both socket actors', () => {
    expect(
      assessRuntimeIdleDuration({
        periodic: periodic({
          active: rows(ids.slice(0, 2)),
          connected_idle: rows([ids[2]]),
          while_open_idle: rows(ids.slice(0, 2)),
        }),
        phases,
        namespaces,
      }),
    ).toMatchObject({
      complete: false,
      unknownPhases: ['connected_idle'],
      phases: [
        { name: 'connected_idle', missingActors: ['RuntimeRelay', 'FasMcpAgent'] },
        { name: 'while_open_idle', complete: true },
        { name: 'active', complete: true },
      ],
    });
  });
  it('requires both relay and MCP observations in every idle window and control', () => {
    const all = Object.fromEntries(phases.map((phase) => [phase.name, rows(ids.slice(0, 2))]));
    expect(
      assessRuntimeIdleDuration({ periodic: periodic(all), phases, namespaces }).complete,
    ).toBe(true);
    for (const phase of phases) {
      const incomplete = { ...all, [phase.name]: rows([ids[0]]) };
      expect(
        assessRuntimeIdleDuration({ periodic: periodic(incomplete), phases, namespaces }),
      ).toMatchObject({ complete: false, unknownPhases: [phase.name] });
    }
  });
  it('does not accept missing actor metadata, invalid durations, date-only data or unknown units', () => {
    const all = Object.fromEntries(phases.map((phase) => [phase.name, rows(ids.slice(0, 2))]));
    for (const input of [
      { namespaces: [] },
      { namespaces: namespaces.slice(0, 1) },
      { namespaces: [namespaces[0], { ...namespaces[1], id: ids[0] }] },
      { periodic: { ...periodic(all), phaseAttributionSupported: false } },
      { periodic: { ...periodic(all), fieldDefinitions: [] } },
      {
        periodic: periodic({
          ...all,
          connected_idle: [
            ...rows([ids[0]]),
            { dimensions: { namespaceId: ids[1] }, sum: { duration: Number.NaN } },
          ],
        }),
      },
    ])
      expect(
        assessRuntimeIdleDuration({ periodic: periodic(all), phases, namespaces, ...input })
          .complete,
      ).toBe(false);
  });
});
