import { useCallback, useEffect, useRef, useState } from 'react'
import { API_URL, authHeaders } from './builder/lib/api'
interface Policy { paused: boolean; mode: 'idle' | 'low'; apps: string[] }
interface Node {
  id: string; label: string; online: boolean; lastSeenAt: number; staleAt: number
  status: string; reason: string; version: string; platform: string; capabilities: string[]
  policy: Policy; effectivePolicy: Policy; completed: number; failed: number
  current: {appId: string; jobId: string; completed: number; total: number} | null
}
const button = 'rounded-lg border border-line px-3 py-2 text-sm text-ink hover:bg-panel-hover disabled:opacity-50'
const reasons: Record<string,string> = {coder_busy:'Coder is working',ci_busy:'CI job is running',load:'Waiting for spare capacity',power:'Waiting for AC power',thermal:'Cooling down',remote_pause:'Paused from your account',local_pause:'Paused on this machine',no_work:'No eligible work',model_error:'Model unavailable',network:'Connection interrupted'}
/** Only account-owned nodes are returned. Desired policy stays distinct from reported state. */
export function GenerationNodes({token}: {token: string | null}) {
  return <OwnedGenerationNodes key={token ?? 'signed-out'} token={token} />
}
function OwnedGenerationNodes({token}: {token: string | null}) {
  const [nodes,setNodes] = useState<Node[] | null>(null)
  const [error,setError] = useState('')
  const [pending,setPending] = useState('')
  const lifetime = useRef(new AbortController())
  const loading = useRef<AbortController | null>(null)
  const load = useCallback(async () => {
    if (lifetime.current.signal.aborted) return
    loading.current?.abort()
    const controller = new AbortController()
    loading.current = controller
    const signal = AbortSignal.any([controller.signal, lifetime.current.signal])
    try {
      const res = await fetch(`${API_URL}/v1/generation/nodes`, {headers:authHeaders(token), signal})
      if (!res.ok) throw new Error()
      const list = ((await res.json()) as {nodes:Node[]}).nodes
      if (!signal.aborted) {setNodes(list); setError('')}
    } catch {if (!signal.aborted) setError('Could not load your generation nodes.')}
  },[token])
  useEffect(() => {
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController()
    void load()
    const timer = setInterval(() => { if (!document.hidden) void load() },15000)
    return () => {clearInterval(timer); lifetime.current.abort(); loading.current?.abort()}
  },[load])
  const update = async (node:Node, policy:Policy) => {
    const signal = lifetime.current.signal
    if (signal.aborted) return
    setPending(node.id)
    try {
      const res = await fetch(`${API_URL}/v1/generation/nodes/${encodeURIComponent(node.id)}/policy`,{method:'PUT',headers:authHeaders(token),body:JSON.stringify(policy),signal})
      if (!res.ok) throw new Error()
      await load()
    } catch {if (!signal.aborted) setError('Could not update the node. Try again.')} finally {if (!signal.aborted) setPending('')}
  }
  const revoke = async (node:Node) => {
    if (!confirm(`Disconnect ${node.label}? Its generation credential will be revoked.`)) return
    const signal = lifetime.current.signal
    if (signal.aborted) return
    setPending(node.id)
    try {
      const res = await fetch(`${API_URL}/v1/generation/nodes/${encodeURIComponent(node.id)}`,{method:'DELETE',headers:authHeaders(token),signal})
      if (!res.ok) throw new Error()
      await load()
    } catch {if (!signal.aborted) setError('Could not revoke the node. Try again.')} finally {if (!signal.aborted) setPending('')}
  }
  return <section className="space-y-4">
    <div className="rounded-2xl border border-line bg-panel p-5 space-y-2">
      <h2 className="font-semibold text-ink-strong">Your generation nodes</h2>
      <p className="text-sm text-muted">Connect each computer with the FAS CLI and approve it with this account. Your nodes appear here after their first heartbeat.</p>
      <p className="text-sm text-muted">Requires Node.js 22 or newer and FFmpeg installed on the computer. The CLI does not bundle FFmpeg.</p>
      <pre className="overflow-x-auto rounded-lg border border-line p-3 text-xs"><code>{`npm install -g @freeappstore/cli
fas node pair --label "My computer"
fas node install --model kokoro@v1.0
fas node run --app lingualisten --mode low`}</code></pre>
      <p className="text-sm text-muted">Approve the pairing link while signed into this account. Install downloads the selected speech model. Choose the app you want to help; repeat <code>--app</code> for more apps.</p>
      <p className="text-sm text-muted">Low speed uses one thread with breaks between sentences. Idle only requires a local activity monitor so the worker can yield to coders and CI jobs.</p>
      <p className="text-sm text-muted">Node settings apply on its next check-in. Local app permissions, coder and CI priority, and machine safety limits always apply.</p>
      <p className="text-sm text-muted">Community generation handles public app jobs. Private story translation stays in its separate local queue.</p>
      <button className={button} onClick={() => void load()}>Refresh nodes</button>
    </div>
    {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    {nodes === null && !error && <p className="text-muted">Loading nodes…</p>}
    {nodes?.length === 0 && <p className="text-muted">No generation nodes connected to your account yet.</p>}
    {nodes?.map(node => <NodeCard key={node.id} node={node} pending={pending === node.id} update={policy => void update(node,policy)} revoke={() => void revoke(node)} />)}
  </section>
}
function NodeCard({node,pending,update,revoke}:{node:Node;pending:boolean;update:(p:Policy)=>void;revoke:()=>void}) {
  const [apps,setApps] = useState(node.policy.apps.join(', '))
  useEffect(() => setApps(node.policy.apps.join(', ')),[node.policy.apps.join(',')])
  const online = node.online && node.staleAt > Date.now()
  return <article className="rounded-2xl border border-line bg-panel p-5 space-y-3">
    <h3 className="font-semibold text-ink-strong">{node.label}</h3>
    <p className="text-sm text-muted">{online ? node.status : 'Offline'} · {node.platform} · Version {node.version}</p>
    <p className="text-sm text-muted">Last seen {new Date(node.lastSeenAt).toLocaleString()}{reasons[node.reason] && ` · ${reasons[node.reason]}`}</p>
    {online && node.current && <p className="text-sm">{node.current.appId}: {node.current.completed} / {node.current.total} sentences</p>}
    <p className="text-sm text-muted">{node.completed} submitted · {node.failed} failed since worker start</p>
    <p className="text-sm text-muted">Models: {node.capabilities.join(', ') || 'None reported'}</p>
    <p className="text-sm text-muted">Reported mode: {node.effectivePolicy.mode === 'idle' ? 'Idle only' : 'Low speed'}{node.effectivePolicy.paused ? ' · Paused' : ''}. Requested: {node.policy.paused ? 'Pause' : 'Run'}.</p>
    <div className="flex flex-wrap items-center gap-3">
      <button className={button} disabled={pending} onClick={() => update({...node.policy,paused:!node.policy.paused})}>{node.policy.paused ? 'Resume node' : 'Pause node'}</button>
      <label className="text-sm">Requested mode <select aria-label={`Mode for ${node.label}`} className={button} disabled={pending} value={node.policy.mode} onChange={e => update({...node.policy,mode:e.target.value as Policy['mode']})}><option value="idle">Idle only</option><option value="low">Low speed</option></select></label>
      <button className={button} disabled={pending} onClick={revoke}>Revoke node</button>
    </div>
    <label className="block text-sm">Allowed apps (comma separated)<input aria-label={`Apps for ${node.label}`} className="block mt-1 rounded-lg border border-line bg-panel p-2 w-full" value={apps} onChange={e => setApps(e.target.value)} /></label>
    <button className={button} disabled={pending || apps.split(',').filter(a=>a.trim()).some(a=>!/^[a-z][a-z0-9-]{0,29}[a-z0-9]$/.test(a.trim()))} onClick={() => update({...node.policy,apps:[...new Set(apps.split(',').map(a=>a.trim()).filter(Boolean))]})}>Save allowed apps</button>
    <p className="text-xs text-muted">An empty list stops new work. Adding an app here also requires permission on the node.</p>
  </article>
}
