import { useState } from 'react'
import type { FormEvent } from 'react'
import { API_URL, authHeaders } from './builder/lib/api'

export type LibraryAuth = {
  signedIn?: boolean
  getToken?: () => string | null
  onSignIn?: (provider: 'github' | 'google') => void
}
const control = 'min-h-[44px] max-w-full rounded-lg border border-line bg-panel px-3 py-2 text-sm text-ink disabled:opacity-50'

export function AudioReport({ id, version, signedIn, getToken, onSignIn }: LibraryAuth & { id: string; version: string }) {
  const [reason, setReason] = useState('poor_quality')
  const [note, setNote] = useState('')
  const [status, setStatus] = useState('')
  const [saving, setSaving] = useState(false)
  const submit = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true); setStatus('')
    try {
      const token = getToken?.()
      if (!token) { setStatus('Sign in again to send this report.'); return }
      const response = await fetch(`${API_URL}/v1/generation/library/reports`, {
        method: 'POST', headers: authHeaders(token), body: JSON.stringify({ id, version, reason, note }),
      })
      setStatus(response.ok ? 'Report sent. Audio stays available while the issue is investigated.' : response.status === 409 ? 'This audio changed. Refresh the library before reporting it.' : `Could not send report (HTTP ${response.status}). Try again.`)
    } catch { setStatus('Could not send report. Try again.') }
    finally { setSaving(false) }
  }
  return <details className="mt-3 text-sm">
    <summary className="min-h-[44px] cursor-pointer py-3 text-accent">Report audio issue</summary>
    {!signedIn ? <div className="space-y-2"><p>Sign in to report this audio version.</p><div className="flex flex-wrap gap-2">
      <button type="button" className={control} onClick={() => onSignIn?.('github')}>Sign in with GitHub</button>
      <button type="button" className={control} onClick={() => onSignIn?.('google')}>Sign in with Google</button>
    </div></div> : <form className="space-y-3" onSubmit={submit} aria-label="Report audio issue">
      <label className="block">Problem<select className={`${control} mt-1 block w-full`} value={reason} onChange={event => setReason(event.target.value)}>
        <option value="poor_quality">Poor audio quality</option><option value="wrong">Wrong speech or pronunciation</option><option value="offensive">Offensive content</option><option value="other">Other</option>
      </select></label>
      <label className="block">Details (optional)<textarea className={`${control} mt-1 block w-full`} maxLength={200} value={note} onChange={event => setNote(event.target.value)} /></label>
      <button type="submit" className={control} disabled={saving}>{saving ? 'Sending…' : 'Send report'}</button>
      {status && <p role="status">{status}</p>}
    </form>}
  </details>
}

type Report = { id: string; appId: string; contentId: string; contentType: string; reason: string; note: string | null; createdAt: number }
/** Shared-pool reports are handled after publication; closing one never withdraws content. */
export function LibraryReports({ signedIn, getToken }: LibraryAuth) {
  const [reports, setReports] = useState<Report[] | null>(null)
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  if (!signedIn) return null
  const load = async () => {
    setBusy(true); setStatus('')
    try {
      const response = await fetch(`${API_URL}/v1/generation/library/reports`, { headers: authHeaders(getToken?.() ?? null) })
      if (!response.ok) { setStatus(response.status === 403 ? 'Report management is available to platform admins.' : 'Could not load reports. Try again.'); return }
      setReports(((await response.json()) as {reports: Report[]}).reports)
    } catch { setStatus('Could not load reports. Try again.') }
    finally { setBusy(false) }
  }
  const close = async (report: Report, decision: 'resolved' | 'dismissed') => {
    setBusy(true); setStatus('')
    try {
      const response = await fetch(`${API_URL}/v1/generation/library/reports/decision`, {
        method: 'PUT', headers: authHeaders(getToken?.() ?? null), body: JSON.stringify({ appId: report.appId, contentId: report.contentId, status: decision }),
      })
      if (!response.ok) { setStatus('Could not close reports. Try again.'); return }
      setReports(previous => previous?.filter(row => row.appId !== report.appId || row.contentId !== report.contentId) ?? null)
    } catch { setStatus('Could not close reports. Try again.') }
    finally { setBusy(false) }
  }
  return <details className="rounded-xl border border-line bg-panel p-4">
    <summary className="min-h-[44px] cursor-pointer py-3 font-semibold">Library issue reports (admins)</summary>
    <p className="mb-3 text-sm text-muted">Reports do not block publication. Resolve after fixing an issue, or dismiss it. Closing reports does not withdraw audio or translations.</p>
    <button type="button" className={control} onClick={load} disabled={busy}>Load reports</button>
    {status && <p role="status" className="mt-2 text-sm">{status}</p>}
    {reports?.length === 0 && <p className="mt-2 text-sm">No open library reports.</p>}
    {reports?.map(report => <div className="mt-3 space-y-2 border-t border-line pt-3 text-sm" key={report.id}>
      <p className="wrap-anywhere">{report.contentType} · {report.appId} · {report.contentId}</p>
      <p>{report.reason} · {new Date(report.createdAt).toLocaleString()}</p>
      <p className="whitespace-pre-wrap wrap-anywhere">{report.note}</p>
      <div className="flex flex-wrap gap-2"><button type="button" className={control} disabled={busy} onClick={() => close(report, 'resolved')}>Resolve reports</button><button type="button" className={control} disabled={busy} onClick={() => close(report, 'dismissed')}>Dismiss reports</button></div>
    </div>)}
    {!!reports?.length && <p className="mt-3 text-xs text-muted">Showing at most 200 open reports. Close handled reports and reload to see more.</p>}
  </details>
}
