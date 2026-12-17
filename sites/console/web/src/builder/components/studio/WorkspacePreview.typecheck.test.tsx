// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WorkspacePreview } from './WorkspacePreview';
import type { PreviewAttempt } from '../../lib/preview-schedule';

type FrameProps = { attempt: PreviewAttempt; visible: boolean; onRunning: (id: string) => void; onTypecheck: (id: string, errors: string[]) => void };
const { current, frames } = vi.hoisted(() => ({
  current: { revision: 'a' },
  frames: new Map<string, FrameProps>(),
}));
vi.mock('../../hooks/useWorkspace', () => ({ useWorkspace: () => ({
  snapshot: { revision: current.revision.repeat(64), files: { 'web/src/App.tsx': current.revision } },
  origin: 'https://preview-project.freeappstore.online', active: false, cached: false, error: null, storageProblem: null, refresh: vi.fn(),
}) }));
vi.mock('./PreviewFrame', () => ({ PreviewFrame: (props: FrameProps) => {
  frames.set(props.attempt.id, props);
  useEffect(() => undefined, []);
  return <iframe title={props.visible ? 'Draft preview' : 'Preparing draft preview'} />;
} }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const typeError = "web/src/App.tsx(5,8) TS2305: Module '\"@freeappstore/sdk/ui\"' has no exported member 'SettingSpec'.";

it('reports the draft preview, then its type errors for the same revision, and ignores them for another (#1019)', async () => {
  vi.useFakeTimers();
  const fetchMock = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetchMock);
  const posted = () => (fetchMock.mock.calls as unknown as [string, RequestInit][])
    .filter(([, init]) => init.method === 'POST').map(([, init]) => JSON.parse(init.body as string));
  const container = document.createElement('div'); document.body.append(container);
  const root = createRoot(container);
  const render = () => root.render(<WorkspacePreview accountId="owner" sessionId="project" isStreaming={false} updateSignal={0} liveUrl={null} onRepair={vi.fn()} />);
  try {
    await act(async () => render());
    const first = [...frames.values()].at(-1)!;
    await act(async () => first.onRunning(first.attempt.id));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    // The preview ran; no typecheck has finished, so nothing is claimed about types.
    expect(posted()).toEqual([{ revision: 'a'.repeat(64), errors: [] }]);

    await act(async () => first.onTypecheck(first.attempt.id, [typeError]));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posted().at(-1)).toEqual({ revision: 'a'.repeat(64), errors: [], typeErrors: [typeError] });
    expect(container.textContent).toContain('1 type error');

    // The source changed: the old result says nothing about the new revision.
    current.revision = 'b';
    await act(async () => render());
    const next = [...frames.values()].at(-1)!;
    await act(async () => next.onRunning(next.attempt.id));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posted().at(-1)).toEqual({ revision: 'b'.repeat(64), errors: [] });
    expect(container.textContent).not.toContain('type error');

    // A clean typecheck is reported as clean (empty), which is different from not having run.
    await act(async () => next.onTypecheck(next.attempt.id, []));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posted().at(-1)).toEqual({ revision: 'b'.repeat(64), errors: [], typeErrors: [] });
  } finally {
    act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.useRealTimers();
  }
});
