import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import 'fake-indexeddb/auto'
import {siteOf} from '../extension/sites.js'

const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json',import.meta.url)))
const popup = 'chrome-extension://demo/options.html'
const a = 'https://docs.example.org/guide?private=123'
const b = 'https://other.example.org/guide'

test('区分 X、普通网页和浏览器限制页面', () => {
  for (const host of ['www.x.com','x.com','twitter.com','www.twitter.com']) {
    assert.equal(siteOf('https://' + host + '/a').kind,'x')
  }
  for (const url of [undefined,'chrome://extensions','file:///test','https://chromewebstore.google.com/detail/test']) {
    assert.equal(siteOf(url).kind,'unsupported')
  }
  for (const url of [a,b,'https://x.com.example.org','http://localhost:8080/']) {
    assert.equal(siteOf(url).kind,'web')
  }
})

test('后台校验授权、动态注册、已打开标签页、缓存隔离与权限撤回', async t => {
  let listener, removed, installed, registered, granted = false
  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch; delete globalThis.chrome })
  const store = {config:{model:'demo',baseUrl:'https://api.example.com'}}
  const requests = [], injected = [], disabled = []
  const tabs = [a,b,'https://x.com/home','chrome://settings','http://docs.example.org/page'].map((url,id) => ({url,id}))
  globalThis.chrome = {
    runtime:{
      id:'demo', getURL:()=>popup, getManifest:()=>manifest,
      onMessage:{addListener(fn){listener=fn}}, onInstalled:{addListener(fn){installed=fn}}
    },
    storage:{
      onChanged:{addListener(){}},
      local:{async setAccessLevel(){}, async get(key){return {[key]:store[key]}}, async set(data){Object.assign(store,data)}}
    },
    permissions:{
      async contains({origins}) {return origins.length === 1 || granted},
      onRemoved:{addListener(fn){removed=fn}}
    },
    tabs:{
      async query(query){return query.active ? [tabs[0]] : tabs},
      async sendMessage(id, msg){if (msg.type === 'disableWeb') disabled.push(id)}
    },
    scripting:{
      async getRegisteredContentScripts(){return registered ? [registered] : []},
      async registerContentScripts([script]){assert.ok(!registered);registered=script},
      async updateContentScripts([script]){assert.ok(registered);registered=script},
      async unregisterContentScripts({ids}){assert.deepEqual(ids,[registered.id]);registered=undefined},
      async executeScript({target,files}){injected.push([target.tabId,files])}
    }
  }
  globalThis.fetch = async (url, options) => {
    const {messages} = JSON.parse(options.body)
    requests.push(JSON.parse(messages[1].content))
    return Response.json({choices:[{message:{content:'结果 ' + requests.length}}]})
  }
  await import('../extension/background.js')
  const send = (msg,url=popup,frameId=0) => new Promise(resolve => {
    listener(msg,{id:'demo',url,frameId},resolve)
  })
  const set = (change,url) => send({type:'setSites',...change},url)
  const item = {kind:'selection',id:'fake',text:'Agent',context:{parent:'irrelevant',before:'A'.repeat(510),after:'B'}}
  const translate = {type:'translate',item}
  assert.equal((await send({type:'sites'})).enabled,false)
  assert.equal((await set({enabled:true})).ok,false)
  granted = true
  assert.equal((await send(translate,a)).ok,false)
  assert.equal((await set({enabled:true},a)).ok,false)
  assert.equal((await set({enabled:true})).enabled,true)
  assert.deepEqual(registered.matches,manifest.optional_host_permissions)
  assert.ok(manifest.content_scripts[0].matches.every(pattern=>registered.excludeMatches.includes(pattern)))
  assert.deepEqual(registered.js,['web.js','ui.js','content.js'])
  assert.deepEqual(injected.map(([id])=>id),[0,1,4])
  assert.ok(injected.every(([,files])=>files === registered.js))
  assert.equal((await send(translate,a,1)).ok,false)
  assert.equal((await send({...translate,item:{...item,kind:'post'}},a)).ok,false)
  for (const type of ['read','clear','sites','test','count']) assert.equal((await send({type,item},a)).ok,false)
  assert.equal(requests.length,0)
  assert.equal((await send(translate,a)).value,'结果 1')
  assert.deepEqual(requests[0],{text:'Agent',context:{before:'A'.repeat(450),after:'B'}})
  assert.ok((await send(translate,a)).reused)
  assert.equal((await send(translate,b)).value,'结果 2')
  assert.equal((await send({type:'explain',item},a)).value,'结果 3')
  store.webSites.blocked = ['docs.example.org']
  registered.excludeMatches.push('*://docs.example.org/*')
  await installed()
  assert.deepEqual(store.webSites,{enabled:true})
  assert.ok(!registered.excludeMatches.includes('*://docs.example.org/*'))
  assert.deepEqual(injected.slice(-3).map(([id])=>id),[0,1,4])
  assert.ok((await send(translate,a)).reused)
  assert.equal((await set({hostname:'docs.example.org',blocked:true})).ok,false)
  assert.equal((await set({enabled:false})).enabled,false)
  assert.equal(registered,undefined)
  assert.equal((await send(translate,a)).ok,false)
  assert.equal((await send({type:'appearance'},'https://x.com/')).ok,true)
  await set({enabled:true})
  registered = undefined
  await installed()
  assert.ok(registered)
  granted = false
  await removed({origins:['https://*/*']})
  assert.equal((await send(translate,a)).ok,false)
  assert.equal(registered,undefined)
  assert.equal(store.webSites.enabled,false)
  assert.equal(requests.length,3)
})

test('未响应的标签页不会阻塞后续关闭，后台立即拒绝请求', async t => {
  const {siteSettings, allowed} = await import('../extension/sites.js')
  const store = {}
  const pending = Promise.withResolvers()
  t.after(() => { pending.resolve(); delete globalThis.chrome })
  globalThis.chrome = {
    runtime:{getManifest:()=>manifest},
    permissions:{async contains(){return true}},
    storage:{local:{async get(){return store}, async set(data){Object.assign(store,data)}}},
    tabs:{async query(){return [{id:1,url:a}]}, async sendMessage(){return pending.promise}},
    scripting:{
      async getRegisteredContentScripts(){return []},
      async registerContentScripts(){},
      async executeScript(){return pending.promise}
    }
  }
  const change = enabled => siteSettings({type:'setSites',enabled})
  const changes = Promise.all([change(true),change(false)])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(await allowed(),false)
  pending.resolve()
  await changes
})
