import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import express from 'express'
import {attachHubRelay} from './hub-relay.ts'

test('an existing two-device relay accepts a third device and rejects a fourth',async t=>{
 const app=express(),httpServer=createServer(app),state={relays:{}}
 const relay=attachHubRelay({app,httpServer,getState:()=>state,persist:async()=>{}})
 relay.mountRawPrefix()
 app.use(express.json())
 relay.mountControlRoutes()
 await new Promise(resolve=>httpServer.listen(0,'127.0.0.1',resolve))
 t.after(()=>httpServer.close())
 const base='http://127.0.0.1:'+httpServer.address().port
 const hubId='test-relay',secret=randomUUID()
 const call=(path,data)=>fetch(base+path,{
  redirect:'manual',headers:{'X-Relay-Secret':secret,'Content-Type':'application/json'},
  method:data?'POST':'GET',body:JSON.stringify(data)
 })
 const status=async()=>await (await call('/api/relay/status/'+hubId)).json()
 const issue=()=>call('/api/relay/pair-code',{hubId})
 const pair=code=>call('/h/'+hubId+'/_pair',{code})
 const reg=await call('/api/relay/register',{hubId,secret})
 assert.equal(reg.status,201)
 assert.equal((await reg.json()).maxDevices,3)
 for(let i=0;i<3;i++){
  if(i===2)state.relays[hubId].maxDevices=2
  assert.equal((await status()).maxDevices,3)
  const res=await issue()
  assert.equal(res.status,200)
  const {code}=await res.json()
  assert.equal((await pair(code)).status,303)
 }
 assert.equal((await status()).devices.length,3)
 assert.equal((await issue()).status,409)
 assert.equal((await pair('unused')).status,409)
 state.relays[hubId].devices[0].expiresAt=new Date(0).toISOString()
 assert.equal((await issue()).status,200)
 assert.equal((await status()).devices.length,2)
})
