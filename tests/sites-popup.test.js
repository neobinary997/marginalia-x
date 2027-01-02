import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'

const html = readFileSync(new URL('../extension/options.html', import.meta.url), 'utf8')
const settle = () => new Promise(resolve => setImmediate(resolve))
let instance = 0

async function popup(t, initial = {}) {
  const {window} = new JSDOM(html)
  const doc = window.document
  const settings = {enabled: false, ...initial}
  const requests = []
  const changes = []
  let granted = false
  t.after(() => {
    window.close()
    delete globalThis.document
    delete globalThis.chrome
  })
  globalThis.document = doc
  globalThis.chrome = {
    storage: {local: {async get() { return {} }}},
    permissions: {async request({origins}) {
      requests.push(origins)
      return granted
    }},
    runtime: {async sendMessage(message) {
      if (message.type === 'count') return {count: 0}
      if (message.type === 'setSites') {
        changes.push(message)
        settings.enabled = message.enabled
      }
      return {ok: true, ...settings}
    }}
  }
  await import('../extension/options.js?instance=' + ++instance)
  await settle()
  const get = selector => doc.querySelector(selector)
  const click = async selector => {
    get(selector).click()
    await settle()
  }
  return {get, click, requests, changes, grant() { granted = true }}
}

test('首次开启直接申请全站权限，拒绝时保持关闭，关闭时不再申请', async t => {
  const {get, click, requests, changes, grant} = await popup(t)
  const toggle = get('#webToggle')
  toggle.click()
  assert.deepEqual(requests, [['https://*/*', 'http://*/*']])
  await settle()
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.match(get('#sitesStatus').textContent, /未授权/)
  assert.deepEqual(changes, [])
  grant()
  await click('#webToggle')
  assert.equal(toggle.getAttribute('aria-checked'), 'true')
  assert.equal(get('#sites [role=switch]:not(#webToggle)'), null)
  assert.equal(get('#blockedSites'), null)
  assert.equal(get('#sitesStatus').textContent, '')
  await click('#webToggle')
  assert.equal(toggle.getAttribute('aria-checked'), 'false')
  assert.equal(requests.length, 2)
  assert.deepEqual(changes, [{type: 'setSites', enabled: true}, {type: 'setSites', enabled: false}])
})

test('站点设置读取失败时仍可编辑模型和外观', async t => {
  const {get} = await popup(t, {ok: false, error: '读取失败'})
  assert.ok(get('#sites').disabled)
  assert.equal(get('#sitesStatus').textContent, '读取失败')
  assert.equal(get('#fields').disabled, false)
  assert.equal(get('#appearance').disabled, false)
})
