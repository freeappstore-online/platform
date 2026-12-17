// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TranslationContributions, TranslationReport } from './TranslationContributions'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
let root: Root
let container: HTMLDivElement
const flush = () => act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve() })
const getToken = () => 'console-session'
const button = (label: string) => [...container.querySelectorAll('button')].find(element => element.textContent === label)!
function input(label: string, value: string) {
  const element = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)!
  const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')!.set!.call(element, value)
    element.dispatchEvent(new Event('input', { bubbles: true }))
  })
}
function submit(label: string) {
  act(() => container.querySelector(`form[aria-label="${label}"]`)!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
}
beforeEach(() => { container = document.createElement('div'); document.body.append(container); root = createRoot(container) })
afterEach(() => { act(() => root.unmount()); container.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('publishes only after explicit consent and submit, immediately without a review request', async () => {
  const onPublished = vi.fn()
  const fetch = vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST' ? Response.json({ item: { id: 'human:one', status: 'published' } }, { status: 201 }) : Response.json({ items: [], nextCursor: null }))
  vi.stubGlobal('fetch', fetch)
  await act(async () => root.render(<TranslationContributions signedIn getToken={getToken} onPublished={onPublished} />))
  expect(fetch).not.toHaveBeenCalled()
  act(() => button('Open contributions').click()); await flush()
  input('Exact source text', 'A little licensed test.')
  input('Your translation', '一段测试文字。')
  input('Source edition identifier', 'edition:2026:one')
  input('Passage identifier', '1')
  input('Source credit author', 'Source author'); input('Source credit url', 'https://example.org/source')
  input('Translator credit author', 'Contributor'); input('Translator credit url', 'https://example.org/contributor')
  expect(button('Publish to shared library').disabled).toBe(true)
  expect(fetch.mock.calls.every(([, init]) => !init?.method)).toBe(true)
  act(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  submit('Publish translation'); await flush()
  const posts = fetch.mock.calls.filter(([, init]) => init?.method === 'POST')
  expect(posts).toHaveLength(1)
  expect(posts[0][0]).toBe('https://api.freeappstore.online/v1/translations/contributions')
  expect(JSON.parse(posts[0][1]!.body as string)).toMatchObject({ origin: 'human', publicConsent: true, sourceText: 'A little licensed test.', targetText: '一段测试文字。', edition: 'edition:2026:one', passage: '1' })
  expect(new Headers(posts[0][1]!.headers).get('Authorization')).toBe('Bearer console-session')
  expect(container.textContent).toContain('Published to the shared translation library. No review is required.')
  expect(onPublished).toHaveBeenCalledOnce()
})

it('reports an exact published version without claiming it was withdrawn', async () => {
  const fetch = vi.fn(async () => Response.json({ ok: true }))
  vi.stubGlobal('fetch', fetch)
  await act(async () => root.render(<TranslationReport id="human:version-one" signedIn getToken={getToken} />))
  act(() => button('Report a translation issue').click())
  input('Translation issue', 'This passage omits the final sentence.')
  submit('Report translation issue'); await flush()
  expect(fetch).toHaveBeenCalledOnce()
  const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
  expect(url).toContain('/human%3Aversion-one/report')
  expect(JSON.parse(init.body as string)).toEqual({ version: 'human:version-one', note: 'This passage omits the final sentence.' })
  expect(container.textContent).toContain('does not automatically remove the translation')
})

it('requires sign-in to contribute or report and offers both sign-in providers', async () => {
  const onSignIn = vi.fn()
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  await act(async () => root.render(<TranslationContributions onSignIn={onSignIn} onPublished={vi.fn()} />))
  act(() => button('Open contributions').click())
  expect(container.querySelector('form')).toBeNull()
  act(() => button('Sign in with Google').click())
  expect(onSignIn).toHaveBeenCalledWith('google')
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps unsaved text on a failed publication and never claims it is live', async () => {
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => init?.method === 'POST' ? Response.json({ error: 'Invalid source licence' }, { status: 400 }) : Response.json({ items: [] })))
  const onPublished = vi.fn()
  await act(async () => root.render(<TranslationContributions signedIn getToken={getToken} onPublished={onPublished} />))
  act(() => button('Open contributions').click()); await flush()
  input('Your translation', 'Keep this draft.')
  act(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click())
  submit('Publish translation'); await flush()
  expect(container.querySelector<HTMLTextAreaElement>('[aria-label="Your translation"]')!.value).toBe('Keep this draft.')
  expect(container.querySelector('[role="alert"]')!.textContent).toBe('Invalid source licence')
  expect(onPublished).not.toHaveBeenCalled()
})
