#!/usr/bin/env node
// SPDX-License-Identifier: MIT
import { once } from 'node:events'
import { BOARD, MAX_MESSAGE, dispatch } from './core.mjs'

const options = {
  allowWrites: process.env.OOG_ALLOW_WRITES === '1',
  approvalKey: crypto.randomUUID() + crypto.randomUUID(),
  fetchBoard(req) {
    if (new URL(req.url).origin !== BOARD) throw new Error()
    return fetch(req, {signal: AbortSignal.timeout(12000), redirect:'error',credentials:'omit'})
  }
}

async function processLine(line) {
  let response
  try {
    const message = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(line))
    response = await dispatch(message, options)
  } catch {
    response = {jsonrpc:'2.0',id:null,error:{code:-32700,message:'Invalid JSON or size limit exceeded'}}
  }
  if (response && !process.stdout.write(JSON.stringify(response)+'\n')) {
    await once(process.stdout,'drain')
  }
}
// Drop oversized frames through the next newline without buffering their contents.
let frame=Buffer.alloc(0), dropping=false
for await (const chunk of process.stdin) {
  let start=0
  while (start < chunk.length) {
    const end=chunk.indexOf(10,start)
    const data=chunk.subarray(start,end<0?chunk.length:end)
    if(frame.length+data.length>MAX_MESSAGE)dropping=true
    if(!dropping)frame=Buffer.concat([frame,data])
    if(end<0)break
    if(dropping || frame.length)await processLine(dropping?Buffer.alloc(0):frame)
    frame=Buffer.alloc(0)
    dropping=false
    start=end+1
  }
}
if(dropping || frame.length)await processLine(dropping?Buffer.alloc(0):frame)
