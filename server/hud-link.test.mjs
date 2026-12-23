import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createServer} from 'node:http'
import express from 'express'
import {attachHubRelay} from './hub-relay.ts'

test('Signal HUD shares a full device slot, restricted to HUD until revocation',async t=>{
 const app=express(), httpServer=createServer(app)
 const device={role:'full',id:'d1',expiresAt:new Date(Date.now()+60000).toISOString(),
   tokenHash:createHash('sha256').update('X'.repeat(32)).digest('hex')}
 const devices=[device,{...device,id:'d2',tokenHash:'2'},{...device,id:'d3',tokenHash:'3'}]
 const state={relays:{demo:{hubId:'demo',devices}}}
 let writes=0
 attachHubRelay({app,httpServer,getState:()=>state,persist:async()=>{writes++}}).mountRawPrefix()
 await new Promise(r=>httpServer.listen(0,'127.0.0.1',r))
 t.after(()=>httpServer.close())
 const host='127.0.0.1:'+httpServer.address().port
 const call=(path,headers={},method='POST')=>fetch('http://'+host+'/h/demo/'+path,{
   method,headers:{'x-forwarded-proto':'https',...headers}})
 const headers={origin:'https://'+host,'sec-fetch-site':'same-origin','x-hud-link':'1',cookie:'chb_dev_demo='+'X'.repeat(32)}
 const issue=extra=>call('_hud/link',{...headers,...extra})
 const claim=code=>call('_hud/claim',{'x-hud-claim':code})
 const approve=id=>issue({'x-hud-approve':id})
 const proof='b'.repeat(64)
 const request=()=>call('_hud/request',{'x-hud-request':proof})
 const {label}=await (await request()).json()
 assert.match(label,/^\d{6}$/)
 assert.equal((await (await request()).json()).label,label)
 assert.equal((await claim(proof)).status,202)
 assert.equal((await call('_hud/request',{'x-hud-request':proof,origin:headers.origin})).status,403)
 assert.equal((await call('_hud/link',{'x-hud-approve':'pending'})).status,403)
 assert.equal((await issue({origin:'https://example.org'})).status,403)
 assert.equal((await issue({cookie:''})).status,403)
 device.role='readonly'
 assert.equal((await issue()).status,403)
 assert.equal((await approve('pending')).status,403)
 device.role='full'
 const old=await (await issue()).json()
 const {code}=await (await issue()).json()
 assert.equal((await claim(old.code)).status,403)
 const result=await claim(code)
 assert.equal(result.status,204)
 assert.equal((await claim(code)).status,403)
 assert.equal(writes,1)
 const cookie=result.headers.get('set-cookie').split(';')[0]
 const hud='app-signal-hud/relay-session/'
 const get=async path=>(await call(path,{cookie},'GET')).status
 assert.equal(await get(hud),503) // authorized, fixture has no PC tunnel
 assert.equal(await get('api/sessions'),401)
 assert.equal((await issue({cookie})).status,403)
 assert.equal((await call('api/sessions',headers,'GET')).status,503)
 assert.equal(state.relays.demo.devices.length,3)
 const {requests}=await (await approve('pending')).json()
 assert.equal(requests.length,1)
 assert.deepEqual(Object.keys(requests[0]).sort(),['id','label'])
 assert.equal(requests[0].label,label)
 assert.equal((await approve(label)).status,410)
 assert.equal((await claim(proof)).status,202)
 assert.deepEqual(await (await approve(requests[0].id)).json(),{approved:true})
 assert.equal((await approve(requests[0].id)).status,410)
 const native=await claim(proof)
 assert.equal(native.status,204)
 assert.equal((await claim(proof)).status,403)
 assert.equal(await get(hud),401)
 const appCookie=native.headers.get('set-cookie').split(';')[0]
 const checkNative=async()=> (await call(hud,{cookie:appCookie},'GET')).status
 assert.equal(await checkNative(),503)
 assert.equal(state.relays.demo.devices.length,3)
 state.relays.demo.devices.shift()
 assert.equal(await checkNative(),401)
 assert.equal(await get(hud),401)
})
