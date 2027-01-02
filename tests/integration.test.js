import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, existsSync} from 'node:fs'
import {JSDOM} from 'jsdom'
import 'fake-indexeddb/auto'

const asset = path => new URL('../extension/' + path, import.meta.url)
const read = path => readFileSync(asset(path),'utf8')

test('安装入口引用的文件均存在，静态内容脚本只匹配 X 和 Twitter', () => {
  const manifest = JSON.parse(read('manifest.json'))
  assert.equal(manifest.action.default_popup, 'options.html')
  assert.deepEqual(manifest.action.default_icon, manifest.icons)
  const popup = new JSDOM(read(manifest.action.default_popup))
  assert.equal(popup.window.document.querySelector('header img').getAttribute('src'), manifest.icons['128'])
  popup.window.close()
  assert.equal(manifest.options_page, undefined)
  for (const file of [manifest.background.service_worker,manifest.action.default_popup,
    ...manifest.content_scripts.flatMap(entry => entry.js), ...Object.values(manifest.icons ?? {})]) {
    assert.ok(existsSync(asset(file)),file)
  }
  for (const rule of manifest.content_scripts.flatMap(entry => entry.matches)) {
    assert.match(rule,/^https:\/\/(www\.)?(x|twitter)\.com\/\*$/)
  }
  assert.deepEqual(manifest.permissions,['storage','scripting'])
  assert.deepEqual(manifest.optional_host_permissions,['https://*/*','http://*/*'])
})

test('使用模拟 Chrome 和模型串联设置弹窗、后台消息、缓存和错误处理',async t => {
  const url = 'chrome-extension://demo/options.html'
  const dom = new JSDOM(read('options.html'),{url})
  const doc = dom.window.document
  const systemDark = new dom.window.EventTarget()
  systemDark.matches = true
  dom.window.matchMedia = () => systemDark
  const originalFetch = globalThis.fetch
  t.after(() => {
    dom.window.close()
    globalThis.fetch = originalFetch
    delete globalThis.chrome
    delete globalThis.document
  })
  let listener
  let storageListener
  const storage = {}
  const notifications = []
  let granted = false
  let trusted = false
  let cleared = false
  const calls = []
  const send = (msg,from='https://x.com/home') => new Promise(resolve => {
    assert.equal(listener(msg,{url:from,id:'demo',tab:{windowId:7}},resolve),true)
  })
  globalThis.document = doc
  globalThis.chrome = {
    runtime: {
      onInstalled: {addListener() {}}, getURL: () => url, id:'demo', onMessage:{addListener(fn){ listener=fn }},
      sendMessage: msg => send(msg,url)
    },
    storage: {
      onChanged: {addListener(fn){storageListener=fn}},
      local:{
        async setAccessLevel({accessLevel}){trusted = accessLevel==='TRUSTED_CONTEXTS'},
        async get(key){return {[key]:storage[key]}},
        async set(data){
          Object.assign(storage,data)
          const changes = Object.fromEntries(Object.entries(data).map(([key,newValue]) => [key,{newValue}]))
          storageListener(changes,'local')
        }
      }
    },
    action: {async openPopup({windowId}){assert.equal(windowId,7)}},
    permissions: {
      onRemoved: {addListener() {}},
      async request({origins}){assert.deepEqual(origins,['https://api.example.com/*']);return granted},
      async contains(){return granted}
    },
    tabs:{async query(){return [{id:5}]},async sendMessage(id,msg){
      notifications.push(msg)
      cleared=id===5 && msg.type==='cleared'
    }}
  }
  globalThis.fetch = async (address, options) => {
    calls.push({address:String(address),...options})
    const prompt = JSON.parse(options.body).messages[0].content
    const content = prompt.includes('阅读助手') ? '测试解读' : '测试译文'
    return Response.json({choices:[{message:{content}}]})
  }
  await import('../extension/background.js')
  await import('../extension/options.js')
  assert.ok(trusted)
  assert.equal(doc.querySelector('#state').textContent,'待配置')
  assert.equal(doc.querySelector('#appearance [aria-pressed="true"]').dataset.appearance,'auto')
  assert.equal(doc.documentElement.dataset.appearance,'dark')
  systemDark.matches = false
  systemDark.dispatchEvent(new dom.window.Event('change'))
  assert.equal(doc.documentElement.dataset.appearance,'light')
  assert.deepEqual(await send({type:'appearance'}),{ok:true,appearance:'auto'})
  const help = doc.querySelector('#help')
  help.click()
  assert.equal(doc.querySelector('#addressHint').hidden,false)
  help.click()
  assert.equal(doc.querySelector('#addressHint').hidden,true)
  assert.deepEqual(await send({type:'count'},url),{ok:true,count:0})
  assert.equal((await send({type:'count'})).ok,false)
  assert.deepEqual(await send({type:'settings'}),{ok:true})
  delete chrome.action.openPopup
  assert.match((await send({type:'settings'})).error,/工具栏/)
  const set = (id,value) => {
    doc.getElementById(id).value = value
    doc.getElementById(id).dispatchEvent(new dom.window.Event('input',{bubbles:true}))
  }
  const submit = async id => {
    doc.querySelector('#settings').requestSubmit(doc.querySelector(id))
    await new Promise(resolve => setImmediate(resolve))
    return doc.querySelector('#status').textContent
  }
  set('baseUrl','https://api.example.com/v1')
  set('model','example')
  set('apiKey','mock-value')
  assert.equal(doc.querySelector('#state').textContent,'未保存')
  assert.equal(doc.querySelector('#apiKey').type,'password')
  doc.querySelector('#reveal').click()
  assert.equal(doc.querySelector('#apiKey').type,'text')
  assert.match(await submit('.primary'),/请允许/)
  assert.equal(doc.querySelector('#apiKey').type,'password')
  assert.equal(storage.config,undefined)
  granted = true
  assert.match(await submit('#test'),/连接成功/)
  assert.equal(storage.config,undefined)
  assert.equal(doc.querySelector('#settings button[type="submit"]').className,'primary')
  assert.match(await submit('.primary'),/已保存/)
  assert.equal(doc.querySelector('#state').textContent,'已保存')
  const {config} = storage
  doc.querySelector('[data-appearance="dark"]').click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(doc.documentElement.dataset.appearance,'dark')
  assert.deepEqual(storage,{config,appearance:'dark'})
  assert.deepEqual(notifications,[{type:'appearance',appearance:'dark'}])
  assert.deepEqual(await send({type:'appearance'}),{ok:true,appearance:'dark'})
  assert.equal(doc.querySelector('#state').textContent,'已保存')
  for (const appearance of ['light','auto']) {
    doc.querySelector(`#appearance [data-appearance="${appearance}"]`).click()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(storage,{config,appearance})
    assert.equal(doc.documentElement.dataset.appearance,'light')
  }
  const item = {kind:'post', id:'32', text:'A post'}
  assert.equal((await send({type:'read',item})).value,undefined)
  assert.equal(calls.length,1)
  assert.equal((await send({type:'translate',item})).value,'测试译文')
  assert.equal(calls[1].address,'https://api.example.com/v1/chat/completions')
  assert.equal(calls[1].headers.Authorization,'Bearer mock-value')
  assert.deepEqual(await send({type:'read',item}),{ok:true,value:'测试译文'})
  assert.deepEqual(await send({type:'count'},url),{ok:true,count:1})
  assert.equal((await send({type:'test',config})).ok,false)
  assert.equal((await send({type:'clear'})).ok,false)
  assert.equal((await send({type:'translate',item},'https://x.com.invalid/')).ok,false)
  assert.equal((await send({type:'explain',item},'https://x.com.invalid/')).ok,false)
  assert.equal(calls.length,2)
  const explain = {type:'explain',item:{...item,context:{parent:'Previous post'}}}
  assert.equal((await send(explain)).value,'测试解读')
  assert.equal((await send(explain)).reused,true)
  assert.equal(calls.length,3)
  assert.deepEqual(JSON.parse(JSON.parse(calls[2].body).messages[1].content),
    {text:item.text,context:explain.item.context})
  assert.equal((await send({...explain,force:true})).value,'测试解读')
  assert.equal(calls.length,4)
  assert.deepEqual(await send({type:'read',item}),{ok:true,value:'测试译文'})
  assert.deepEqual(await send({type:'count'},url),{ok:true,count:2})
  set('baseUrl','https://different.example.com/v1')
  assert.equal(doc.querySelector('#apiKey').value,'')
  assert.ok((await send({type:'clear'},url)).ok)
  assert.ok(cleared)
  assert.deepEqual(await send({type:'count'},url),{ok:true,count:0})
  assert.equal((await send({type:'read',item})).value,undefined)
})
