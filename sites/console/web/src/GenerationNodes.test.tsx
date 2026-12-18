// @vitest-environment happy-dom
import {act} from 'react'
import {createRoot, type Root} from 'react-dom/client'
import {beforeEach, afterEach, expect, it, vi} from 'vitest'
import {GenerationNodes} from './GenerationNodes'
;(globalThis as {IS_REACT_ACT_ENVIRONMENT?: boolean}).IS_REACT_ACT_ENVIRONMENT = true
let root:Root
let host:HTMLDivElement
beforeEach(() => {host=document.createElement('div');document.body.append(host);root=createRoot(host)})
afterEach(() => {act(()=>root.unmount());host.remove();vi.unstubAllGlobals()})
const flush = () => act(async()=>{for(let i=0;i<8;i++) await Promise.resolve()})
const node = {id:'n',label:'My worker',online:true,lastSeenAt:Date.now(),staleAt:Date.now()+90000,status:'running',reason:'none',platform:'linux-x64',version:'0.4.162',capabilities:['kokoro@1.0'],policy:{paused:false,mode:'idle',apps:['books']},effectivePolicy:{paused:false,mode:'idle',apps:['books']},completed:2,failed:1,current:{appId:'books',jobId:'j',completed:1,total:8}}
it('shows owned nodes, keeps reported state separate from requested pause, and sends authenticated control',async()=>{
  let paused=false
  const fetchMock = vi.fn(async (_url:string,init?:RequestInit) => {
    if(init?.method==='PUT'){paused=JSON.parse(init.body as string).paused;return Response.json({})}
    return Response.json({nodes:[{...node,policy:{...node.policy,paused}}]})
  })
  vi.stubGlobal('fetch',fetchMock)
  await act(async()=>root.render(<GenerationNodes token="account-token"/>));await flush()
  expect(host.textContent).toContain('My worker')
  expect(host.textContent).toContain('books: 1 / 8 sentences')
  expect(host.textContent).toContain('2 submitted')
  await act(async()=>[...host.querySelectorAll('button')].find(b=>b.textContent==='Pause node')!.click());await flush()
  const change=fetchMock.mock.calls.find(([,init])=>init?.method==='PUT')!
  expect(change[0]).toBe('https://api.freeappstore.online/v1/generation/nodes/n/policy')
  expect(change[1]?.headers).toMatchObject({Authorization:'Bearer account-token'})
  expect(JSON.parse(change[1]?.body as string)).toEqual({paused:true,mode:'idle',apps:['books']})
  expect(host.textContent).toContain('running')
  expect(host.textContent).toContain('Requested: Pause')
})
it('marks a stale running report offline and hides its old progress',async()=>{
  vi.stubGlobal('fetch',async()=>Response.json({nodes:[{...node,staleAt:0}]}))
  await act(async()=>root.render(<GenerationNodes token="t"/>));await flush()
  expect(host.textContent).toContain('Offline')
  expect(host.textContent).not.toContain('1 / 8 sentences')
})
it('shows a failed request rather than an empty success',async()=>{
  vi.stubGlobal('fetch',async()=>new Response('',{status:401}))
  await act(async()=>root.render(<GenerationNodes token="t"/>));await flush()
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Could not load')
  expect(host.textContent).not.toContain('No generation nodes connected')
})
it('clears old account data and cancels requests when the account changes',async()=>{
  let finishOld!:(r:Response)=>void
  let oldSignal:AbortSignal|undefined
  vi.stubGlobal('fetch',vi.fn((_url:string,init:RequestInit)=>{
    if((init.headers as Record<string,string>).Authorization==='Bearer old'){
      oldSignal=init.signal as AbortSignal
      return new Promise<Response>(resolve=>{finishOld=resolve})
    }
    return Promise.resolve(Response.json({nodes:[]}))
  }))
  await act(async()=>root.render(<GenerationNodes token="old"/>));await flush()
  await act(async()=>root.render(<GenerationNodes token="new"/>));await flush()
  expect(oldSignal?.aborted).toBe(true)
  await act(async()=>finishOld(Response.json({nodes:[node]})));await flush()
  expect(host.textContent).not.toContain('My worker')
  expect(host.textContent).toContain('No generation nodes connected')
})
it('aborts its active request on unmount',async()=>{
  let signal:AbortSignal|undefined
  vi.stubGlobal('fetch',vi.fn((_url:string,init:RequestInit)=>{
    signal=init.signal as AbortSignal
    return new Promise<Response>(()=>{})
  }))
  await act(async()=>root.render(<GenerationNodes token="t"/>));await flush()
  await act(async()=>root.render(<div/>))
  expect(signal?.aborted).toBe(true)
})
