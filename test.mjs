// SPDX-License-Identifier: MIT
// All tests run against fixtures. No test contacts the production board.
import assert from 'node:assert/strict'
import {test} from 'node:test'
import {readFileSync} from 'node:fs'
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {BOARD,handleMcp,dispatch,MAX_MESSAGE,publicIntelligence} from './core.mjs'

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
  assert.deepEqual((await dispatch(rpc('tools/list'),opts)).result.tools.map(t=>t.name),['list_requests','get_intelligence'])
  assert.equal((await dispatch(tool('submit_request',draft),opts)).error.code,-32602)
  assert.equal((await dispatch(rpc('unknown'),opts)).error.code,-32601)
  assert.equal((await dispatch([],opts)).error.code,-32600)
  const n=tool('support_request',{id:'first'});delete n.id
  assert.equal(await dispatch(n,opts),null)
  assert.equal(calls.length,0)
  assert.deepEqual((await dispatch(rpc('tools/list'),{...opts,allowWrites:true,approvalKey:''})).result.tools.map(t=>t.name),['list_requests','get_intelligence'])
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
    assert.deepEqual(lines[2].result.tools.map(t=>t.name),flag==='1'?
      ['list_requests','get_intelligence','support_request','submit_request']:['list_requests','get_intelligence'])
  }
})

const advisory='Verify vendor permissions separately.'
const generated_at='2026-12-30T10:00:00.000Z'
const item={
  id:'4',vendor:'test-crm',product:'Test CRM',scope:'Invoice import',method:'API',event:'updated',
  access:'Conditional',checked_on:'2026-12-20',review_due:'2027-01-10',published_at:'2026-12-29T11:02:03Z',
  external_triggering:'Allowed',external_monitoring:'Conditional',third_party_management:'Unknown',
  source_url:'https://docs.example.org/terms',summary:'Check import scope.',freshness:'current',
  confidence:'limited',changes:['access','guidance']
}
const feed={version:1,generated_at,mode:'snapshot',items:[item],next_cursor:'19',has_more:true,advisory}
const intelligence=arg=>tool('get_intelligence',arg)

test('versions match the manifest and both public reads are enabled without write credentials',async()=>{
  const manifest=name=>JSON.parse(readFileSync(new URL(name,import.meta.url),'utf8'))
  const metadata=manifest('package.json')
  assert.equal(manifest('server.json').version,metadata.version)
  const options={allowWrites:false,fetchBoard(){assert.fail('Discovery cannot read data')}}
  const list=(await dispatch(rpc('tools/list',{_meta:meta}),options)).result
  assert.equal(list._meta['io.modelcontextprotocol/serverInfo'].version,metadata.version)
  const def=list.tools.find(t=>t.name==='get_intelligence')
  assert.equal(def.annotations.readOnlyHint,true)
  assert.equal(def.annotations.destructiveHint,false)
  assert.equal(def.inputSchema.additionalProperties,false)
  assert.equal(def.inputSchema.properties.limit.default,10)
})

test('read-only snapshot uses a fixed public origin, sends no identity and projects only public fields',async()=>{
  const incoming=new Request('https://different.invalid/mcp',{headers:{
    'cf-connecting-ip':'192.0.2.3','oai-authenticated-user-id':'secret',
    cookie:'secret',authorization:'secret',origin:'https://different.invalid'
  }})
  const calls=[]
  const response=await dispatch(intelligence(),{fetchBoard:async req=>{
    calls.push(req)
    return Response.json({...feed,privateNote:'secret',items:[{...item,rawSource:'secret',created_by:'secret',notes:'secret'}]})
  }},incoming)
  assert.equal(calls.length,1)
  const [req]=calls
  assert.equal(req.url,BOARD+'/api/intelligence')
  assert.equal(req.method,'GET')
  assert.equal(req.body,null)
  assert.equal(req.redirect,'manual')
  assert.equal(req.credentials,'omit')
  assert.deepEqual([...req.headers],[['accept','application/json']])
  assert.equal(response.result.isError,false)
  assert.deepEqual(read(response),{untrustedData:true,advisoryOnly:true,...feed})
})

test('history through HTTP preserves long opaque cursors, expiry, withdrawals and quiet polls',async()=>{
  const big='99999999999999999999999999999999'
  const previous='99999999999999999999999999999998'
  const changes={...feed,mode:'changes',next_cursor:big,has_more:false,items:[
    {...item,id:previous,freshness:'review_due',confidence:'expired'},
    {...item,id:big,event:'withdrawn',access:null,checked_on:null,review_due:null,
      external_triggering:null,external_monitoring:null,third_party_management:null,
      freshness:'withdrawn',confidence:'withdrawn',changes:[]}
  ]}
  const calls=[]
  const opts={async fetchBoard(req){
    const path=new URL(req.url)
    calls.push(path)
    return Response.json(path.searchParams.get('after')==='0'?changes:{...changes,items:[]})
  }}
  for(const after of ['0',big]){
    const message=intelligence({after,vendor:'test-crm',limit:2})
    message.params._meta=meta
    const req=bodyReq(message,{'mcp-method':'tools/call','mcp-name':'get_intelligence','mcp-protocol-version':proto})
    const data=read(await (await handleMcp(req,opts)).json())
    assert.equal(data.mode,'changes')
    assert.equal(data.next_cursor,big)
    assert.equal(data.has_more,false)
    assert.deepEqual(data.items,after==='0'?changes.items:[])
    assert.equal(calls.at(-1).pathname,'/api/intelligence')
    assert.deepEqual(Object.fromEntries(calls.at(-1).searchParams),{vendor:'test-crm',limit:'2',after})
  }
  assert.equal(calls.length,2)
})

test('each route rating must use a known value and be null only on withdrawal',()=>{
  const withdrawn={...item,event:'withdrawn',access:null,checked_on:null,review_due:null,
    external_triggering:null,external_monitoring:null,third_party_management:null,
    freshness:'withdrawn',confidence:'withdrawn'}
  const project=row=>publicIntelligence({...feed,items:[row]}).items[0]
  for(const field of ['external_triggering','external_monitoring','third_party_management']){
    for(const value of ['Unknown','Allowed','Conditional','Denied']){
      assert.equal(project({...item,[field]:value})[field],value)
      assert.throws(()=>project({...withdrawn,[field]:value}))
    }
    for(const invalid of [null,'','allowed','Verified',false,{},['Allowed']]){
      assert.throws(()=>project({...item,[field]:invalid}))
    }
    for(const row of [item,withdrawn]){
      const copy={...row}
      delete copy[field]
      assert.throws(()=>project(copy))
    }
  }
})

test('malformed filters, write arguments and notifications never invoke the intelligence API',async()=>{
  let count=0
  const options={allowWrites:true,approvalKey:crypto.randomUUID(),fetchBoard(){count++;throw new Error()}}
  for(const args of [null,[],{url:'https://different.invalid'},{operatorApproved:true},{confirmation:'x'},
    ...['','Test','two words','-a','a-','a--b','a.b','a/b','aa?after=0','a\n','x'.repeat(65),4,null].map(vendor=>({vendor})),
    ...['','01','1.2','1e1','-1','1 ','1'.repeat(33),3,false,null].map(after=>({after})),
    ...[0,-1,1.5,21,'1',true,null].map(limit=>({limit}))]){
    assert.equal((await dispatch(intelligence(args),options)).result.isError,true)
  }
  const msg=intelligence({after:'0'})
  delete msg.id
  assert.equal(await dispatch(msg,options),null)
  assert.equal(count,0)
})

test('invalid or incomplete pages cannot silently advance cursors or pass hidden properties through',()=>{
  const stream={...feed,mode:'changes'}
  const opts={vendor:'test-crm',after:'3',limit:1}
  assert.deepEqual(publicIntelligence(stream,opts),stream)
  for(const update of [{version:2},{generated_at:'2026-02-30T00:00:00Z'},{mode:'snapshot'},
    {next_cursor:'3'},{next_cursor:'-1'},{next_cursor:19},{items:[]},{items:[item,item]},
    {items:'not an array'},{has_more:1},{advisory:[]},
    ...[{id:'03'},{id:'3'},{id:'20'},{id:0},{vendor:'different'},{scope:[]},{method:null},
       {changes:['wrong']},{changes:['route','route']},{changes:[{private:'data'}]},
       {checked_on:'2026-02-29'},{review_due:'2026-12-20'},{published_at:'tomorrow'},
       {access:'Allowed'},{confidence:'reviewing'},{freshness:'review_due'},{event:'withdrawn'},
       {event:'other'},{summary:'a'.repeat(1201)},{source_url:'https://token@docs.example.org'},
       {source_url:'http://docs.example.org'},{source_url:'https://docs.example.org/?secret=1'}]
      .map(changes=>({items:[{...item,...changes}]}))]){
    assert.throws(()=>publicIntelligence({...stream,...update},opts))
  }
  for(const items of [[item,item],[{...item,id:'5'},item]]){
    assert.throws(()=>publicIntelligence({...stream,items},{after:'0'}))
  }
  assert.throws(()=>publicIntelligence({...stream,has_more:false,items:[],next_cursor:'1'},opts))
})

test('rate limits, cursor errors, failures and oversized pages yield a sanitized single error',async()=>{
  for(const result of [()=>{throw Error('secret')},...([302,400,429,500].map(status=>()=>new Response('secret',{status}))),
    ()=>new Response(JSON.stringify(feed)),()=>Response.json({...feed,secret:'x'.repeat(128*1024)}),
    ()=>new Response('secret',{headers:{'content-type':'application/json'}}),()=>Response.json({error:'secret'})]){
    let attempts=0
    const reply=await dispatch(intelligence({after:'1'}),{fetchBoard(){attempts++;return result()}})
    assert.equal(attempts,1)
    assert.equal(reply.result.isError,true)
    assert.deepEqual(Object.keys(read(reply)),['error'])
    assert.doesNotMatch(read(reply).error,/secret|write might|contribution/i)
  }
})
