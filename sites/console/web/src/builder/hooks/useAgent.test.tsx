// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AuthContext } from './useAuth'
import { type Agent, useAgent } from './useAgent'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
let agent: Agent
const user = { id: 'u1', login: 'creator', avatarUrl: null }
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve() })

function Probe() {
  agent = useAgent()
  return null
}

function deferred() {
  let resolve!: (r: Response) => void
  const promise = new Promise<Response>((r) => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  localStorage.setItem('fas:session', JSON.stringify({ token: 't', user }))
  localStorage.setItem('fas_current_project', 'A')
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(() => {
  act(() => root.unmount())
  container.remove()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

async function mount(route: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('/v1/agent/sessions?limit=')) {
      return json({ sessions: [
        { id: 'A', name: 'Alpha', deployed: false, createdAt: 1, updatedAt: 2 },
        { id: 'B', name: 'Beta', deployed: false, createdAt: 1, updatedAt: 1 },
      ] })
    }
    return route(url, init)
  })
  vi.stubGlobal('fetch', fetchMock)
  await act(async () => root.render(
    <AuthContext.Provider value={{ user, loading: false, signIn: () => {}, signOut: () => {} }}>
      <Probe />
    </AuthContext.Provider>,
  ))
  await flush()
  return fetchMock
}

const history = (text: string) => json({ messages: [{ role: 'user', content: text }, { role: 'assistant', content: `re: ${text}` }] })

it("drops a slow history response for the project the user already left (#755)", async () => {
  const slowA = deferred()
  const fetchMock = await mount((url) => {
    if (url.endsWith('/session/A/history')) return slowA.promise
    if (url.endsWith('/session/B/history')) return history('build B')
    return json({})
  })
  act(() => agent.switchProject('B'))
  await flush()
  expect(agent.messages.map((m) => m.content)).toContain('build B')

  slowA.resolve(history('build A'))
  await flush()
  expect(agent.messages.map((m) => m.content)).toContain('build B')
  expect(agent.messages.map((m) => m.content)).not.toContain('build A')
  expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('/sessions/B/messages') && i?.method === 'PUT')).toBe(false)
})

it('reports a history error when the evicted DO is empty and the D1 copy fails (#755)', async () => {
  await mount((url) => {
    if (url.endsWith('/session/A/history')) return json({ messages: [] })
    if (url.endsWith('/v1/agent/sessions/A')) return json({ error: 'boom' }, 500)
    return json({})
  })
  expect(agent.historyError).toBe(true)
})

const config = { provider: 'anthropic', model: 'test', apiKey: '', temperature: 0.7, maxTokens: 1000 }
const sse = (events: Array<{ type: string; data: unknown }>) => new Response(events.map((event) => `data: ${JSON.stringify({ type: event.type, data: typeof event.data === 'string' ? event.data : JSON.stringify(event.data) })}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })

const view = (over: Record<string, unknown> = {}) => ({ items: [], awaitingApproval: false, messages: [], model: null, provider: null, active: false, waiting: [], ...over })
const settle = () => act(async () => { for (let i = 0; i < 30; i++) await new Promise((resolve) => setTimeout(resolve, 0)) })
/** A project whose orchestrator accepts a message and starts a task that streams `events` on /live. */
function orchestrated(events: Array<{ type: string; data: unknown }>, extra?: (url: string) => Response | undefined) {
  return (url: string) => {
    const other = extra?.(url)
    if (other) return other
    if (url.endsWith('/orchestrator/message')) return json(view({ active: true }))
    if (url.endsWith('/live')) return sse(events)
    if (url.endsWith('/orchestrator')) return json(view())
    return url.endsWith('/history') ? history('before') : json({})
  }
}

it('shows named file outcomes once even when stream events replay out of order', async () => {
  const call = { id: 'w1', name: 'write_file', turnId: 'turn-1', input: { path: 'web/src/App.tsx', content: 'PRIVATE BODY' } }
  await mount(orchestrated([
    { type: 'tool_progress', data: { ...call, phase: 'preparing' } },
    { type: 'tool_call', data: { ...call, phase: 'queued' } },
    { type: 'tool_result', data: { id: 'w1', tool: 'write_file', isError: false, turnId: 'turn-1' } },
    { type: 'tool_call', data: call },
    { type: 'text', data: 'Updated the app.' },
  ]))
  await act(async () => agent.sendMessage('Update it', config))
  await settle()
  const tools = agent.messages.filter((message) => message.role === 'tool')
  expect(tools.map((message) => message.content)).toEqual(['Wrote web/src/App.tsx'])
  expect(JSON.stringify(tools)).not.toContain('PRIVATE BODY')
})

it.each(['live', 'error'])('preserves terminal %s deployment status when tool_result follows it', async (phase) => {
  const status = phase === 'live' ? { phase, appUrl: 'https://timer.freeappstore.online' } : { phase, error: 'Build failed' }
  await mount(orchestrated([
    { type: 'tool_call', data: { id: 'd1', name: 'deploy', input: { id: 'timer' }, turnId: 'turn-1' } },
    { type: 'deploy_status', data: status },
    { type: 'tool_result', data: { id: 'd1', tool: 'deploy', isError: phase === 'error', turnId: 'turn-1' } },
    { type: 'text', data: 'Checked the deployment.' },
  ]))
  await act(async () => agent.sendMessage('Publish it', config))
  await settle()
  expect(agent.deployState).toEqual(status)
})

it('restores file-specific results from the rich D1 fallback without source bodies', async () => {
  await mount((url) => {
    if (url.endsWith('/history')) return json({ messages: [] })
    if (url.endsWith('/v1/agent/sessions/A')) return json({ session: { messages: [
      { role: 'assistant', turnId: 'old-turn', toolCalls: [{ id: 'r1', name: 'read_file', input: { path: 'web/src/App.tsx', secret: 'key-marker' } }] },
      { role: 'tool_result', turnId: 'old-turn', toolResults: [{ id: 'r1', isError: false, content: 'source-body-marker' }] },
    ] } })
    return json({})
  })
  expect(agent.messages.map((message) => message.content)).toEqual(['Read web/src/App.tsx'])
  expect(JSON.stringify(agent.messages)).not.toMatch(/key-marker|source-body-marker/)
})

const taskId = '00000000-0000-0000-0000-000000000001'
const promptTask = { id: taskId, prompt: 'Fix wrapping', status: 'running', startedAt: 100, activities: [], changedFiles: [] }
it('loads authoritative tasks and maps streamed prompt and reply to their own task', async () => {
  await mount(orchestrated([
    { type: 'task', data: promptTask },
    { type: 'text', data: 'Updated wrapping' },
    { type: 'task', data: { ...promptTask, status: 'completed', completedAt: 200, result: 'Updated wrapping' } },
  ], (url) => url.endsWith('/history') ? history('older prompt') : undefined))
  expect(agent.tasks).toEqual([]) // Legacy history never invents success.
  await act(async () => agent.sendMessage('Fix wrapping', config))
  await settle()
  expect(agent.tasks).toHaveLength(1)
  expect(agent.tasks[0]).toMatchObject({ id: taskId, status: 'completed' })
  expect(agent.messages.filter((m) => m.turnId === taskId).map((m) => m.content)).toEqual(['Fix wrapping', 'Updated wrapping'])
  act(() => agent.switchProject('B'))
  expect(agent.tasks).toEqual([])
  await flush()
})
it('drops stale task history after switching projects and never sends local queued prompts on refresh', async () => {
  const slowA = deferred()
  const fetchMock = await mount((url) => {
    if (url.endsWith('/session/A/history')) return slowA.promise
    if (url.endsWith('/session/B/history')) return history('Beta')
    return json({})
  })
  act(() => agent.switchProject('B'))
  await flush()
  slowA.resolve(json({ tasks: [promptTask], messages: [{ role: 'user', content: 'A' }] }))
  await flush()
  expect(agent.tasks).toEqual([])
  expect(agent.orchestrator.items).toEqual([])
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/chat'))).toBe(false)
})
it('sends a message to the orchestrator, shows its reply and the planned tasks, and never starts a task itself (#1044)', async () => {
  const item = (n: number, title: string) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, title, prompt: `Do ${title}`, origin: 'orchestrator', attempt: 1, createdAt: 1 })
  const fetchMock = await mount((url, init) => {
    if (url.endsWith('/history')) return history('older prompt')
    if (url.endsWith('/orchestrator/message')) {
      expect(JSON.parse(init!.body as string)).toEqual({ message: 'A timer app', aiConfig: config })
      return json(view({ items: [item(1, 'Timer'), item(2, 'Alarm')], awaitingApproval: true, messages: [{ role: 'user', content: 'A timer app', at: 1 }, { role: 'assistant', content: 'Here is a plan.', at: 2 }] }))
    }
    return json(view())
  })
  await act(async () => agent.sendMessage('A timer app', config))
  expect(agent.orchestrator.items.map((row) => row.title)).toEqual(['Timer', 'Alarm'])
  expect(agent.orchestrator.awaitingApproval).toBe(true)
  expect(agent.orchestrator.messages.map((message) => message.content)).toEqual(['A timer app', 'Here is a plan.'])
  expect(agent.isStreaming).toBe(false)
  expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/chat'))).toBe(false)

  // Approving, reordering and removing are calls to the server, which owns the order.
  const bodies: Record<string, unknown> = {}
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const path = String(url).split('/orchestrator')[1]
    if (path && init?.body) bodies[path] = JSON.parse(init.body as string)
    if (path === '/reorder') return json(view({ items: [item(2, 'Alarm'), item(1, 'Timer')], awaitingApproval: true }))
    if (path === '/approve') return json(view({ items: [item(1, 'Timer')], active: false }))
    return json(view())
  })
  await act(async () => agent.reorderBacklog([item(2, 'Alarm').id]))
  expect(bodies['/reorder']).toEqual({ order: [item(2, 'Alarm').id] })
  expect(agent.orchestrator.items.map((row) => row.title)).toEqual(['Alarm', 'Timer'])
  await act(async () => agent.approveBacklog(config))
  expect(bodies['/approve']).toEqual({ aiConfig: config })
  expect(agent.orchestrator.awaitingApproval).toBe(false)
})
it('shows an orchestrator error in the chat instead of dropping the message', async () => {
  await mount((url) => url.endsWith('/orchestrator/message') ? json({ error: 'No API key found.' }, 400) : url.endsWith('/history') ? history('before') : json({}))
  await act(async () => agent.sendMessage('Build it', config))
  expect(agent.orchestrator.messages.map((message) => [message.role, message.content])).toEqual([['user', 'Build it'], ['assistant', 'Error: No API key found.']])
  expect(agent.planning).toBe(false)
})
it('follows the tasks the server starts one after another while the page is open (#1044)', async () => {
  const second = { ...promptTask, id: '00000000-0000-0000-0000-000000000002', prompt: 'Add the footer' }
  let lives = 0
  let views = 0
  await mount((url) => {
    if (url.endsWith('/history')) return history('before')
    if (url.endsWith('/orchestrator/message')) return json(view({ active: true }))
    if (url.endsWith('/live')) {
      lives++
      return lives === 1
        ? sse([{ type: 'task', data: promptTask }, { type: 'text', data: 'Wrapping fixed.' }, { type: 'task', data: { ...promptTask, status: 'completed', completedAt: 200 } }])
        : sse([{ type: 'task', data: second }, { type: 'text', data: 'Footer added.' }, { type: 'task', data: { ...second, status: 'completed', completedAt: 300 } }])
    }
    if (url.endsWith('/orchestrator')) return json(view({ active: ++views === 1 })) // the second task is running when the first ends
    return json({})
  })
  await act(async () => agent.sendMessage('Fix wrapping, then add a footer', config))
  await settle()
  expect(lives).toBe(2)
  expect(agent.tasks.map((task) => [task.prompt, task.status])).toEqual([['Fix wrapping', 'completed'], ['Add the footer', 'completed']])
  expect(agent.messages.filter((message) => message.role === 'assistant').map((message) => message.content)).toEqual(['re: before', 'Wrapping fixed.', 'Footer added.'])
  expect(agent.isStreaming).toBe(false)
})
it('follows a task the server is already running when the project opens', async () => {
  let lives = 0
  await mount((url) => {
    if (url.endsWith('/session/A/history')) return json({ messages: [{ role: 'user', content: 'Older' }], tasks: [], orchestrator: view({ active: true }) })
    if (url.endsWith('/live')) { lives++; return sse([{ type: 'task', data: promptTask }, { type: 'text', data: 'Working on it.' }]) }
    return json(view())
  })
  await settle()
  expect(lives).toBe(1)
  expect(agent.messages.some((message) => message.content === 'Working on it.')).toBe(true)
})
it('reloads the tasks when the orchestrator says a waiting task is no longer waiting', async () => {
  const waiting = { ...promptTask, status: 'needs_input', question: 'Which one?', options: ['A', 'B'] }
  let loads = 0
  await mount((url) => {
    if (url.endsWith('/session/A/history')) {
      loads++
      // The second load is after the orchestrator gave the task up.
      return json({ messages: [{ role: 'user', content: 'Fix wrapping', turnId: taskId }], tasks: [loads === 1 ? waiting : { ...waiting, status: 'interrupted', reason: 'Given up by the user.' }], orchestrator: view({ waiting: loads === 1 ? [taskId] : [] }) })
    }
    if (url.endsWith('/orchestrator/pause')) return json(view({ waiting: [] }))
    return json(view())
  })
  expect(agent.tasks[0]).toMatchObject({ status: 'needs_input' })
  await act(async () => agent.pauseBacklog())
  await settle()
  expect(agent.tasks[0]).toMatchObject({ status: 'interrupted' })
})
it('answers a waiting publish through the orchestrator, and a skipped task through /chat then shows it ended (#1058)', async () => {
  const waitingPublish = { ...promptTask, id: '00000000-0000-0000-0000-0000000000a1', origin: 'publish', status: 'needs_input', question: 'Publish keeps failing', options: ['Try again', 'Stop'] }
  const stopped = { ...promptTask, status: 'needs_input', question: 'Out of budget', options: ['Continue with more budget', 'Skip this task'], budgetStop: true }
  let skipped = false
  const seen: string[] = []
  await mount((url, init) => {
    if (url.endsWith('/session/A/history')) return json({ messages: [{ role: 'user', content: 'Fix wrapping', turnId: taskId }], tasks: [waitingPublish, skipped ? { ...stopped, status: 'interrupted', reason: 'Skipped by you.' } : stopped], orchestrator: view() })
    if (url.endsWith('/orchestrator/answer')) { seen.push(`answer ${JSON.parse(init!.body as string).taskId}`); return json(view()) }
    if (url.endsWith('/chat')) { skipped = true; seen.push(`chat ${JSON.parse(init!.body as string).taskId}`); return json(view()) }
    return json(view())
  })
  await act(async () => agent.answerTask(waitingPublish.id, 'Stop', config))
  await act(async () => agent.answerTask(taskId, 'Skip this task', config))
  await settle()
  expect(seen).toEqual([`answer ${waitingPublish.id}`, `chat ${taskId}`])
  expect(agent.tasks.find((task) => task.id === taskId)).toMatchObject({ status: 'interrupted' })
})
it('clears task history and rejects late responses when the signed-in account changes', async () => {
  const old = deferred()
  let loads = 0
  await mount((url) => url.endsWith('/history') ? (++loads === 1 ? old.promise : history('New account')) : json({}))
  const other = { ...user, id: 'u2' }
  localStorage.setItem('fas:session', JSON.stringify({ token: 'other', user: other }))
  await act(async () => root.render(<AuthContext.Provider value={{ user: other, loading: false, signIn: () => {}, signOut: () => {} }}><Probe /></AuthContext.Provider>))
  old.resolve(json({ tasks: [promptTask], messages: [{ role: 'user', content: 'Private old prompt' }] }))
  await flush()
  expect(agent.tasks).toEqual([])
  expect(agent.messages.some((message) => message.content === 'Private old prompt')).toBe(false)
})
it('clears the backlog and starts nothing when the signed-in account changes while a task is followed', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  let orchestrations = 0
  await mount((url) => {
    if (url.endsWith('/history')) return json({ messages: [{ role: 'user', content: 'Owned history' }], orchestrator: view({ active: true, items: [{ id: '00000000-0000-4000-8000-000000000009', title: 'Private plan', prompt: 'p', origin: 'user', attempt: 1, createdAt: 1 }] }) })
    if (url.endsWith('/live')) return new Response(new ReadableStream({ async start(controller) { await gate; controller.close() } }))
    if (url.includes('/orchestrator')) { orchestrations++; return json(view()) }
    return json({})
  })
  await settle()
  expect(agent.orchestrator.items.map((row) => row.title)).toEqual(['Private plan'])
  const other = { ...user, id: 'u2' }
  localStorage.setItem('fas:session', JSON.stringify({ token: 'other', user: other }))
  await act(async () => root.render(<AuthContext.Provider value={{ user: other, loading: false, signIn: () => {}, signOut: () => {} }}><Probe /></AuthContext.Provider>))
  await flush()
  expect(agent.orchestrator.items).toEqual([])
  const before = orchestrations
  finish()
  await settle()
  expect(orchestrations).toBe(before) // the old account's followed task makes no further calls
})
