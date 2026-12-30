// SPDX-License-Identifier: MIT
// All tests run against fixtures. No test contacts the production board.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {handleMcp,dispatch,MAX_MESSAGE} from './core.mjs'

const url='https://board.invalid/api/mcp'
const draft={title:'Check focused changes',obstacle:'Announcements may refer to different editions.',need:'Report the specific editions affected.',kind:'Data',frequency:'Weekly'}
const rpc=(method,params={})=>({jsonrpc:'2.0',id:1,method,params})
const tool=(name,args={})=>rpc('tools/call',{name,arguments:args})
const read=r=>JSON.parse(r.result.content[0].text)
const bodyReq=(body,h={})=>new Request(url,{method:'POST',headers:{'Content-Type':'application/json',...h},body:JSON.stringify(body)})
const proto='2026-07-28'
const meta={'io.modelcontextprotocol/protocolVersion':proto,'io.modelcontextprotocol/clientCapabilities':{}}
function setup(){
  const calls=[]
  const items=[
    {id:'first',title:'A test',summary:'A moderated summary',kind:'Data',status:'Open',label:'Community',supports:1,privateNote:'Excluded'},
    {id:'second',title:'Another test',summary:'Another moderated summary',kind:'Automation',status:'Building',label:'OOG idea',supports:4},
    {id:'secret',title:'Hidden test',summary:'Excluded',kind:'Data',status:'Hidden'}
  ]
  const opts={allowWrites:true,approvalKey:crypto.randomUUID(),async fetchBoard(r){
    const path=new URL(r.url).pathname
    const body=r.method==='POST'?await r.json():null
    calls.push({path,body,headers:r.headers})
    if(path==='/api/requests' && !body)return Response.json({requests:items})
    if(path==='/api/ticket')return Response.json({ticket:crypto.randomUUID()})
    if(path==='/api/requests')return Response.json({status:'pending_review'},{status:202})
    if(path==='/api/support')return Response.json({id:body.id,added:true})
    throw new Error()
  }}
  const run=(name,args,req)=>dispatch(tool(name,args),opts,req)
  return {calls,items,opts,run}
}
test('legacy handshake, ping, notifications, read only default',async()=>{
  const {opts,calls}=setup()
  opts.allowWrites=false
  const init=await dispatch(rpc('initialize',{protocolVersion:'2025-06-18'}),opts)
  assert.equal(init.result.protocolVersion,'2025-06-18')
  assert.deepEqual((await dispatch(rpc('ping'),opts)).result,{})
  assert.deepEqual((await dispatch(rpc('tools/list'),opts)).result.tools.map(t=>t.name),['list_requests'])
  assert.equal((await dispatch(tool('submit_request',draft),opts)).error.code,-32602)
  assert.equal((await dispatch(rpc('unknown'),opts)).error.code,-32601)
  assert.equal((await dispatch([],opts)).error.code,-32600)
  const n=tool('support_request',{id:'first'});delete n.id
  assert.equal(await dispatch(n,opts),null)
  assert.equal(calls.length,0)
  assert.equal((await dispatch(rpc('tools/list'),{...opts,allowWrites:true,approvalKey:''})).result.tools.length,1)
})
test('filter, paginate and exclude unpublished content and internal fields',async()=>{
  const {run}=setup()
  const a=read(await run('list_requests',{kind:'Data'}))
  assert.equal(a.total,1)
  assert.equal(a.requests[0].privateNote,undefined)
  assert.equal(a.requests[0].id,'first')
  assert.equal(read(await run('list_requests',{limit:1})).nextOffset,1)
  assert.equal(read(await run('list_requests',{offset:1})).requests[0].id,'second')
  assert.equal((await run('list_requests',{limit:30})).result.isError,true)
  assert.equal((await run('list_requests',{path:'/api/owner'})).result.isError,true)
})
test('only an unchanged approved preview reaches the private inbox',async()=>{
  const {calls,run}=setup()
  const req=new Request(url,{headers:{'cf-connecting-ip':'192.0.2.3','oai-authenticated-user-id':'A',cookie:'not-forwarded',authorization:'not-forwarded'}})
  const preview=read(await run('submit_request',draft,req))
  assert.equal(preview.status,'preview_only')
  const approved={...draft,confirmation:preview.confirmation,operatorApproved:true}
  for(const candidate of [{...draft,operatorApproved:true},{...approved,operatorApproved:false},{...approved,need:'An unrelated edit'},{...approved,confirmation:'0'.repeat(78)}]){
    assert.equal((await run('submit_request',candidate,req)).result.isError,true)
  }
  for(const other of [new Request(url,{headers:{'cf-connecting-ip':'192.0.2.4','oai-authenticated-user-id':'A'}}),new Request(url,{headers:{'cf-connecting-ip':'192.0.2.3','oai-authenticated-user-id':'B'}}),new Request('https://other.invalid/api/mcp',{headers:req.headers})]){
    assert.equal((await run('submit_request',approved,other)).result.isError,true)
  }
  assert.equal(calls.length,0)
  const result=read(await run('submit_request',approved,req))
  assert.equal(result.status,'pending_review')
  assert.equal(result.published,false)
  assert.equal(result.ticket,undefined)
  assert.deepEqual(calls.map(c=>c.path),['/api/ticket','/api/requests'])
  assert.deepEqual(calls[0].body,{purpose:'request'})
  const {ticket,...fields}=calls[1].body
  assert.equal(ticket.length,36)
  assert.deepEqual(fields,{...draft,author:'Agent'})
  assert.equal(calls[0].headers.get('cookie'),null)
  assert.equal(calls[1].headers.get('authorization'),null)
  assert.equal(calls[0].headers.get('cf-connecting-ip'),'192.0.2.3')
})
test('reject secret-like strings, additional fields and invalid categories before network',async()=>{
  const {run,calls}=setup()
  for(const changes of [{obstacle:'Test contact nobody@example.org'}, {need:'https://example.org'}, {need:'Password=only-a-test'}, {title:'Test\nlogs'}, {author:'Human'}, {frequency:'Sometimes'},{kind:'Unlisted'},{title:123}, {need:'A'}]){
    const r=await run('submit_request',{...draft,...changes})
    assert.ok(r.result.isError)
  }
  assert.equal(calls.length,0)
})
test('voting binds the reviewed public idea to the confirmation',async()=>{
  const {run,calls,items}=setup()
  assert.ok((await run('support_request',{id:'secret'})).result.isError)
  const {confirmation}=read(await run('support_request',{id:'first'}))
  const vote={id:'first',confirmation,operatorApproved:true}
  items[0].summary='Changed'
  assert.ok((await run('support_request',vote)).result.isError)
  assert.ok(calls.every(c=>!c.body))
  items[0].summary='A moderated summary'
  assert.equal(read(await run('support_request',vote)).status,'vote_recorded')
  assert.deepEqual(calls.at(-2).body,{purpose:'support'})
  assert.equal(calls.at(-1).body.id,'first')
})
test('limits and upstream errors are sanitized without retries',async()=>{
  const {run,opts}=setup()
  for(const code of [429,500]){
    let count=0
    opts.fetchBoard=async()=>{count++;return new Response('sensitive error',{status:code})}
    const r=await run('list_requests')
    assert.equal(count,1)
    assert.ok(r.result.isError)
    assert.ok(!JSON.stringify(r).includes('sensitive'))
  }
})
test('HTTP transport gates browser requests and accepts notifications without body',async()=>{
  const {opts}=setup()
  assert.equal((await handleMcp(new Request(url),opts)).status,405)
  const init=rpc('initialize',{protocolVersion:'2025-11-25'})
  assert.equal((await handleMcp(bodyReq(init,{origin:'https://other.invalid'}),opts)).status,403)
  assert.equal((await handleMcp(bodyReq(init,{'content-type':'text/plain'}),opts)).status,415)
  assert.equal((await handleMcp(bodyReq('x'.repeat(MAX_MESSAGE)),opts)).status,413)
  assert.equal((await handleMcp(bodyReq(init),opts)).status,200)
  const response=await handleMcp(bodyReq({jsonrpc:'2.0',method:'notifications/initialized'}),opts)
  assert.equal(response.status,202)
  assert.equal(await response.text(),'')
})
test('stateless discovery, metadata consistency and unsupported versions',async()=>{
  const {opts}=setup()
  const h={'mcp-protocol-version':proto,'mcp-method':'server/discover'}
  const d=rpc('server/discover',{_meta:meta})
  const r=await (await handleMcp(bodyReq(d,h),opts)).json()
  assert.equal(r.result.resultType,'complete')
  assert.ok(r.result.supportedVersions.includes(proto))
  const list=tool('list_requests')
  list.params._meta=meta
  const callHeaders={...h,'mcp-method':'tools/call','mcp-name':'list_requests'}
  assert.equal((await handleMcp(bodyReq(list,callHeaders),opts)).status,200)
  const mismatch=await handleMcp(bodyReq(list,{...callHeaders,'mcp-name':'submit_request'}),opts)
  assert.equal(mismatch.status,400)
  assert.equal((await mismatch.json()).error.code,-32020)
  assert.equal((await handleMcp(bodyReq(d,{'mcp-protocol-version':'1900-01-01'}),opts)).status,400)
})
test('stdio framing, opt-in, oversized and malformed input',()=>{
  const cli=fileURLToPath(new URL('./stdio.mjs',import.meta.url))
  const input=['x'.repeat(20000),'{',JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}),JSON.stringify(rpc('tools/list'))].join('\n')+'\n'
  for(const flag of ['0','1']){
    const r=spawnSync(process.execPath,[cli],{input,encoding:'utf8',env:{OOG_ALLOW_WRITES:flag}})
    assert.equal(r.status,0)
    const lines=r.stdout.trim().split('\n').map(x=>JSON.parse(x))
    assert.equal(lines.length,3)
    assert.equal(lines[0].error.code,-32700)
    assert.equal(lines[1].error.code,-32700)
    assert.equal(lines[2].result.tools.length,flag==='1'?3:1)
  }
})
