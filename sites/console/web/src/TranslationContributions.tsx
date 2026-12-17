import { useEffect, useState } from 'react'
import type { FormEvent } from 'react'
import { API_URL, authHeaders } from './builder/lib/api'

export type TranslationSession = {
  signedIn?: boolean
  getToken?: () => string | null
  onSignIn?: (provider: 'github' | 'google') => void
}
type Credit = { author: string; license: string; url: string }
type Contribution = {
  origin: 'human' | 'model'
  id: string; sourceText: string; targetText: string; sourceLang: string; targetLang: string
  sourceScript: string; targetScript: string; edition: string; passage: string
  sourceAttribution: Credit; targetAttribution: Credit; contentHash: string
  status: 'published' | 'withdrawn' | 'superseded'; canWithdraw: boolean; createdAt: number
}
type Draft = Omit<Contribution, 'origin' | 'id' | 'contentHash' | 'status' | 'canWithdraw' | 'createdAt'> & { supersedes?: string }
const empty = (): Draft => ({ sourceText: '', targetText: '', sourceLang: 'eng', targetLang: 'cmn', sourceScript: 'Latn', targetScript: 'Hans', edition: '', passage: '', sourceAttribution: { author: '', license: 'public-domain', url: '' }, targetAttribution: { author: '', license: 'CC-BY-4.0', url: '' } })
const correction = (item: Contribution): Draft => ({ sourceText: item.sourceText, targetText: item.targetText, sourceLang: item.sourceLang, targetLang: item.targetLang, sourceScript: item.sourceScript, targetScript: item.targetScript, edition: item.edition, passage: item.passage, sourceAttribution: item.sourceAttribution, targetAttribution: item.targetAttribution, supersedes: item.id })
const control = 'min-h-[44px] max-w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm text-ink disabled:opacity-50'

function SignIn({ onSignIn }: TranslationSession) {
  return <div className="flex flex-wrap gap-2">
    <button type="button" className={control} onClick={() => onSignIn?.('github')}>Sign in with GitHub</button>
    <button type="button" className={control} onClick={() => onSignIn?.('google')}>Sign in with Google</button>
  </div>
}
async function checked(response: Response) {
  if (!response.ok) {
    const body = await response.json().catch(() => ({})) as { error?: string }
    throw new Error(body.error || `Request failed (HTTP ${response.status}).`)
  }
  return response
}

/** Only an explicit submit publishes text. Browsing and lookup never create contributions. */
export function TranslationContributions({ signedIn, getToken, onSignIn, onPublished }: TranslationSession & { onPublished: () => void }) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<Draft>(empty)
  const [consent, setConsent] = useState(false)
  const [items, setItems] = useState<Contribution[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [revision, setRevision] = useState(0)
  const [withdrawId, setWithdrawId] = useState<string | null>(null)
  const [note, setNote] = useState('')

  useEffect(() => {
    if (!open || !signedIn) { setItems([]); setCursor(null); return }
    let active = true
    setError('')
    fetch(`${API_URL}/v1/translations/contributions?limit=50`, { headers: authHeaders(getToken?.()) })
      .then(checked).then(response => response.json()).then((page: { items: Contribution[]; nextCursor?: string | null }) => {
        if (active) { setItems(page.items); setCursor(page.nextCursor ?? null) }
      }).catch(error => { if (active) setError(error.message) })
    return () => { active = false }
  }, [open, signedIn, getToken, revision])

  const field = (key: 'sourceText' | 'targetText' | 'sourceLang' | 'targetLang' | 'sourceScript' | 'targetScript' | 'edition' | 'passage', label: string, maxLength: number, multiline = false) => <label className={`block min-w-0 text-sm font-medium ${multiline ? 'sm:col-span-2' : ''}`}>
    {label}
    {multiline ? <textarea aria-label={label} className={`${control} mt-1 block w-full`} rows={4} required maxLength={maxLength} value={draft[key]} onChange={event => setDraft(old => ({ ...old, [key]: event.target.value }))} />
      : <input aria-label={label} className={`${control} mt-1 block w-full`} required={!key.endsWith('Script')} maxLength={maxLength} value={draft[key]} onChange={event => setDraft(old => ({ ...old, [key]: event.target.value }))} />}
  </label>
  const credit = (side: 'sourceAttribution' | 'targetAttribution', label: string) => <fieldset className="min-w-0 space-y-3 rounded-lg border border-line p-3">
    <legend className="px-1 text-sm font-semibold">{label}</legend>
    {(['author', 'url'] as const).map(key => <label key={key} className="block text-sm">{key === 'author' ? 'Credit name' : 'Credit / source URL'}
      <input aria-label={`${label} ${key}`} type={key === 'url' ? 'url' : 'text'} className={`${control} mt-1 block w-full`} required maxLength={key === 'url' ? 2000 : 200} value={draft[side][key]} onChange={event => setDraft(old => ({ ...old, [side]: { ...old[side], [key]: event.target.value } }))} />
    </label>)}
    <label className="block text-sm">Licence
      <select aria-label={`${label} licence`} className={`${control} mt-1 block w-full`} value={draft[side].license} onChange={event => setDraft(old => ({ ...old, [side]: { ...old[side], license: event.target.value } }))}>
        {side === 'sourceAttribution' && <option value="public-domain">Public domain</option>}
        <option value="CC0-1.0">CC0 1.0</option><option value="CC-BY-4.0">CC BY 4.0</option>
      </select>
    </label>
  </fieldset>

  const publish = async (event: FormEvent) => {
    event.preventDefault()
    if (!consent || busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      const response = await checked(await fetch(`${API_URL}/v1/translations/contributions`, {
        method: 'POST', headers: authHeaders(getToken?.()),
        body: JSON.stringify({ ...draft, origin: 'human', publicConsent: true }),
      }))
      const result = await response.json() as { item: Contribution }
      if (result.item.status !== 'published') throw new Error('This version is not published. Refresh the contribution history before retrying.')
      setDraft(empty()); setConsent(false); setRevision(value => value + 1)
      setMessage('Published to the shared translation library. No review is required.'); onPublished()
    } catch (error) { setError((error as Error).message) }
    finally { setBusy(false) }
  }
  const withdraw = async (event: FormEvent) => {
    event.preventDefault()
    if (!withdrawId || busy) return
    setBusy(true); setError(''); setMessage('')
    try {
      await checked(await fetch(`${API_URL}/v1/translations/contributions/${encodeURIComponent(withdrawId)}/withdraw`, {
        method: 'POST', headers: authHeaders(getToken?.()), body: JSON.stringify({ version: withdrawId, note }),
      }))
      setWithdrawId(null); setNote(''); setRevision(value => value + 1)
      setMessage('Withdrawn from current library results. Its version history is preserved.'); onPublished()
    } catch (error) { setError((error as Error).message) }
    finally { setBusy(false) }
  }
  const more = async () => {
    if (!cursor || busy) return
    setBusy(true); setError('')
    try {
      const response = await checked(await fetch(`${API_URL}/v1/translations/contributions?limit=50&cursor=${encodeURIComponent(cursor)}`, { headers: authHeaders(getToken?.()) }))
      const page = await response.json() as { items: Contribution[]; nextCursor?: string | null }
      setItems(old => [...new Map([...old, ...page.items].map(item => [item.id, item])).values()]); setCursor(page.nextCursor ?? null)
    } catch (error) { setError((error as Error).message) }
    finally { setBusy(false) }
  }
  return <section className="space-y-4 rounded-xl border border-line bg-panel p-4 sm:p-5" aria-label="Translation contributions">
    <h2 className="text-lg font-semibold">Contribute a translation</h2>
    <p className="text-sm text-muted">Publish your own translation for everyone to reuse. Contributions appear immediately as unreviewed. People can report problems afterward. Automated batches publish separately with their model and generation credit.</p>
    <button type="button" className={control} aria-expanded={open} onClick={() => setOpen(value => !value)}>{open ? 'Close contributions' : 'Open contributions'}</button>
    {open && !signedIn && <SignIn onSignIn={onSignIn} />}
    {open && signedIn && <>
      <form onSubmit={publish} aria-label="Publish translation" className="space-y-4">
        <p className="text-sm text-muted">Use a stable identifier for the exact source edition and its passage. Matching titles or similar stories do not establish alignment. Credit URLs must use HTTPS. Text and credits will be public.</p>
        {draft.supersedes && <p role="status" className="wrap-anywhere text-sm">Publishing a correction to version {draft.supersedes}. The previous text remains in history.</p>}
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          {field('sourceText', 'Exact source text', 10000, true)}{field('targetText', 'Your translation', 10000, true)}
          {field('sourceLang', 'Source language (ISO 639-3)', 3)}{field('targetLang', 'Translation language (ISO 639-3)', 3)}
          {field('sourceScript', 'Source script (optional)', 4)}{field('targetScript', 'Translation script (optional)', 4)}
          {field('edition', 'Source edition identifier', 500)}{field('passage', 'Passage identifier', 200)}
          {credit('sourceAttribution', 'Source credit')}{credit('targetAttribution', 'Translator credit')}
        </div>
        <label className="flex items-start gap-3 text-sm"><input className="mt-1 size-5 shrink-0" type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} required />I wrote this translation and have the rights to publish both texts publicly under these terms, with these credits, for reuse by any app.</label>
        <div className="flex flex-wrap gap-2"><button className={control} disabled={busy || !consent} type="submit">Publish to shared library</button>{draft.supersedes && <button type="button" className={control} onClick={() => { setDraft(empty()); setConsent(false) }}>Cancel correction</button>}</div>
      </form>
      <div className="space-y-3" aria-label="Contribution history">
        <h3 className="font-semibold">Contribution history</h3>
        {items.map(item => <div key={item.id} className="space-y-2 rounded-lg border border-line p-3">
          <p className="wrap-anywhere text-xs text-muted">{item.status} · {item.edition} · {item.passage}</p>
          <p dir="auto" className="whitespace-pre-wrap wrap-anywhere">{item.sourceText}</p><p dir="auto" className="whitespace-pre-wrap wrap-anywhere">{item.targetText}</p>
          <p className="wrap-anywhere text-xs text-muted">Version {item.id} · SHA-256 {item.contentHash}</p>
          {item.canWithdraw && <div className="flex flex-wrap gap-2">
            {item.origin === 'human' && <button type="button" className={control} disabled={busy} onClick={() => { setDraft(correction(item)); setConsent(false); setMessage('') }}>Correct this version</button>}
            <button type="button" className={control} disabled={busy} onClick={() => { setWithdrawId(item.id); setNote('') }}>Withdraw this version</button>
          </div>}
          {withdrawId === item.id && <form className="space-y-2" onSubmit={withdraw} aria-label="Withdraw translation">
            <label className="block text-sm">Reason for withdrawal<textarea aria-label="Reason for withdrawal" required maxLength={500} className={`${control} mt-1 block w-full`} value={note} onChange={event => setNote(event.target.value)} /></label>
            <button type="submit" className={control} disabled={busy || !note.trim()}>Withdraw from library</button>
          </form>}
        </div>)}
        {cursor && <button type="button" className={control} disabled={busy} onClick={more}>Load more contributions</button>}
      </div>
    </>}
    {message && <p role="status" className="text-sm text-success">{message}</p>}
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </section>
}

export function TranslationReport({ id, signedIn, getToken, onSignIn }: TranslationSession & { id: string }) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const report = async (event: FormEvent) => {
    event.preventDefault(); setBusy(true); setError('')
    try {
      await checked(await fetch(`${API_URL}/v1/translations/contributions/${encodeURIComponent(id)}/report`, {
        method: 'POST', headers: authHeaders(getToken?.()), body: JSON.stringify({ version: id, note }),
      }))
      setOpen(false); setMessage('Issue reported. This does not automatically remove the translation.')
    } catch (error) { setError((error as Error).message) }
    finally { setBusy(false) }
  }
  return <div className="mt-3 space-y-2">
    <button type="button" className={control} onClick={() => setOpen(value => !value)} aria-expanded={open}>Report a translation issue</button>
    {open && (!signedIn ? <SignIn onSignIn={onSignIn} /> : <form onSubmit={report} className="space-y-2" aria-label="Report translation issue">
      <label className="block text-sm">Describe the problem<textarea aria-label="Translation issue" className={`${control} mt-1 block w-full`} value={note} onChange={event => setNote(event.target.value)} required maxLength={500} /></label>
      <button type="submit" className={control} disabled={busy || !note.trim()}>Send report</button>
    </form>)}
    {message && <p role="status" className="text-sm">{message}</p>}{error && <p role="alert" className="text-sm text-danger">{error}</p>}
  </div>
}
