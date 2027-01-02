import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {JSDOM} from 'jsdom'

const source = file => readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8')
const legacy = (id, text, lang = 'en') => `<div data-testid="cellInnerDiv"><article data-testid="tweet">
  <a href="/user/status/${id}"><time></time></a><div lang="${lang}" data-testid="tweetText">${text}</div>
</article></div>`
const modern = (id, text) => `<li><div role="article" data-href="/user/status/${id}">
  <article role="none"><div dir="auto" class="whitespace-pre-wrap" lang="en">${text}</div></article>
</div></li>`

async function until(condition, description) {
  const deadline = Date.now() + 3000
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(description)
    await delay(10)
  }
}

function fixture(t, html, {path = '/user/status/1', cache = new Map(), translate} = {}) {
  const {window} = new JSDOM(`<main>${html}</main>`, {
    url: 'https://x.com' + path, runScripts: 'outside-only', pretendToBeVisual: true
  })
  t.after(() => window.close())
  const doc = window.document
  const shadows = new Map()
  const attach = window.Element.prototype.attachShadow
  window.Element.prototype.attachShadow = function (options) {
    const shadow = attach.call(this, options)
    shadows.set(this, shadow)
    return shadow
  }
  window.CSSStyleSheet.prototype.replaceSync = () => {}
  window.Element.prototype.getBoundingClientRect = function () {
    const top = this.closest('[data-offscreen]') ? 10000 : 100
    return new window.DOMRect(10, top, 500, 50)
  }
  const calls = []
  window.chrome = {runtime: {onMessage: {addListener() {}}, async sendMessage({type, item}) {
    if (type === 'appearance') return {ok:true, appearance:'auto'}
    calls.push({type, item})
    if (type === 'read') return {ok: true, value: cache.get(item.id)}
    if (type === 'translate') {
      const value = translate ? await translate(item) : '译文' + item.id
      cache.set(item.id, value)
      return {ok: true, value}
    }
    throw new Error('未知请求 ' + type)
  }}}
  const scripts = JSON.parse(source('manifest.json')).content_scripts[0].js.map(source)
  // jsdom 的 click() 只能生成非受信事件，模拟用户点击时保留真实的按钮和事件处理流程。
  window.eval(scripts.join('\n;').replaceAll('event.isTrusted', 'true'))
  const buttons = label => [...doc.querySelectorAll('x-reader-ui')].flatMap(host =>
    [...shadows.get(host).querySelectorAll('button')].filter(button =>
      !button.closest('[hidden]') && (button.getAttribute('aria-label') || button.textContent) === label))
  const click = label => {
    const matches = buttons(label)
    assert.equal(matches.length, 1, label)
    matches[0].click()
  }
  const ids = () => calls.filter(call => call.type === 'translate').map(call => call.item.id)
  const context = id => calls.find(call => call.type === 'translate' && call.item.id === id).item.context
  const scroll = () => window.dispatchEvent(new window.Event('scroll'))
  return {window, doc, calls, buttons, click, ids, context, scroll, shadows}
}

test('信息流只读取缓存，详情页仅主帖提供译读入口', async t => {
  const html = '<section>' + legacy(1, 'Topic') + legacy(2, 'Reply') + '</section>'
  const feed = fixture(t, html, {path: '/home'})
  const detail = fixture(t, html)
  feed.scroll()
  detail.scroll()
  await delay(150)
  assert.equal(feed.buttons('译读本帖').length, 0)
  assert.equal(detail.buttons('译读本帖').length, 1)
  for (const page of [feed, detail]) {
    assert.deepEqual(page.calls.map(call => call.type), ['read', 'read'])
  }
})

test('中文主帖含英文产品名时隐藏翻译入口和旧译文，保留解读和译读入口', async t => {
  const page = fixture(t, legacy(1, '新版 Alpha Pro 已发布，支持 Beta 和 Gamma', 'zh-CN'), {
    cache: new Map([['1', '旧译文']])
  })
  assert.equal(page.buttons('翻译成中文').length, 0)
  await delay(0)
  const host = page.doc.querySelector('x-reader-ui')
  assert.equal(page.shadows.get(host).textContent.includes('旧译文'), false)
  assert.equal(page.buttons('帮我理解').length, 1)
  assert.equal(page.buttons('译读本帖').length, 1)
  assert.deepEqual(page.ids(), [])
})

test('译读中文主帖时只翻译英文回复，跳过法语和误标为英文的中文混排', async t => {
  const page = fixture(t, legacy(1, '新版 Alpha Pro 已发布', 'zh') +
    legacy(2, 'Bonjour tout le monde', 'fr') +
    legacy(3, '今天发布了 AlphaPro 和 BetaPlus，大家觉得怎么样？', 'en') +
    legacy(4, 'The new version is available.', 'en-US'))
  page.click('译读本帖')
  await until(() => page.ids().includes('4'), '应翻译英文回复')
  assert.deepEqual(page.ids(), ['4'])
  assert.equal(page.buttons('翻译成中文').length, 0)
  assert.equal(page.buttons('收起译文').length, 1)
})

test('正文不变时，语言标签变更也会撤回和恢复翻译入口', async t => {
  const page = fixture(t, legacy(1, 'Alpha Pro', 'en'))
  const node = page.doc.querySelector('[data-testid="tweetText"]')
  assert.equal(page.buttons('翻译成中文').length, 1)
  node.lang = 'zh-Hans'
  await until(() => page.buttons('翻译成中文').length === 0, '中文标签应撤回翻译入口')
  assert.equal(page.buttons('帮我理解').length, 1)
  node.lang = 'en-GB'
  await until(() => page.buttons('翻译成中文').length === 1, '英文标签应恢复翻译入口')
  page.click('翻译成中文')
  assert.deepEqual(page.ids(), ['1'])
})

test('主帖计入每批 20 条，缓存和中文跳过，用户确认后才继续', async t => {
  const last = Promise.withResolvers()
  const replies = Array.from({length: 23}, (_, i) => modern(i + 4, 'Reply ' + i)).join('')
  const chinese = modern(3, '中文回复').replace('lang="en"', 'lang="zh"')
  const page = fixture(t, '<section><ul>' + modern(1, 'Topic') + modern(2, 'Cached') + chinese + replies + '</ul></section>',
    {cache: new Map([['2', '已有译文']]), translate: item => item.id === '22' ? last.promise : '译文' + item.id})
  page.click('译读本帖')
  await until(() => page.ids().length >= 20, '应发出本批的 20 个请求')
  page.scroll()
  await delay(150)
  const firstBatch = ['1', ...Array.from({length: 19}, (_, i) => String(i + 4))]
  assert.deepEqual(page.ids(), firstBatch)
  last.resolve('末条译文')
  await until(() => page.buttons('继续 20 条')[0]?.disabled === false, '达到上限后应提供继续入口')
  page.scroll()
  await delay(150)
  assert.deepEqual(page.ids(), firstBatch)
  page.click('继续 20 条')
  await until(() => page.ids().length >= 24, '应继续翻译剩余回复')
  assert.deepEqual(page.ids(), [...firstBatch, '23', '24', '25', '26'])
})

test('暂停、恢复和退出控制新请求，滚动后才处理屏外回复', async t => {
  const pending = Promise.withResolvers()
  const page = fixture(t, '<section>' + legacy(1, 'Topic') + legacy(2, 'Reply') +
    legacy(3, 'Later').replace('<article', '<article data-offscreen') + '</section>', {
    translate: item => item.id === '1' ? pending.promise : '译文' + item.id
  })
  page.click('译读本帖')
  await until(() => page.ids().length > 0, '应开始翻译')
  page.click('暂停')
  const paused = page.ids()
  pending.resolve('主帖译文')
  page.scroll()
  await delay(150)
  assert.deepEqual(page.ids(), paused)
  assert.ok(!paused.includes('3'))
  page.click('恢复')
  await until(() => page.ids().includes('2'), '恢复后应处理可见回复')
  await delay(150)
  assert.deepEqual(page.ids(), ['1', '2'])
  page.doc.querySelector('[data-offscreen]').removeAttribute('data-offscreen')
  page.scroll()
  await until(() => page.ids().includes('3'), '滚动后应处理新进入视口的回复')
  page.click('退出')
  page.doc.querySelector('section').insertAdjacentHTML('beforeend', legacy(4, 'After exit'))
  page.scroll()
  await delay(150)
  assert.deepEqual(page.ids(), ['1', '2', '3'])
  assert.equal(page.buttons('译读本帖').length, 1)
})

test('讨论以外的帖子和切换详情后的新内容不会自动翻译', async t => {
  const reply = modern(2, 'Reply').replace('</article>',
    '<div role="link" data-href="/user/status/8"><div data-testid="tweetText">Quote</div></div></article>')
  const page = fixture(t, '<section><ul>' + modern(7, 'Earlier post') + modern(1, 'Topic') + reply +
    '<li><h2>Recommended</h2></li>' + modern(6, 'Recommended post') +
    `</ul></section><aside>${legacy(9, 'Unrelated')}</aside>`)
  page.click('译读本帖')
  await until(() => page.ids().includes('2'), '应处理当前讨论的回复')
  page.window.history.pushState({}, '', '/user/status/3')
  const list = page.doc.querySelector('ul')
  list.innerHTML = modern(3, 'New topic')
  page.scroll()
  await until(() => page.buttons('译读本帖').length === 1, '新详情应恢复手动入口')
  await delay(150)
  assert.deepEqual(page.ids(), ['1', '2'])
  assert.equal(page.buttons('退出').length, 0)
  page.click('译读本帖')
  await until(() => page.ids().includes('3'), '应译读新主帖')
  list.innerHTML = modern(4, 'New reply')
  await until(() => page.ids().includes('4'), '应译读新讨论')
  assert.equal(page.context('4').thread, 'New topic')
  assert.equal(page.context('4').parent, undefined)
})

test('服务出错时暂停且不自动重试，恢复后继续下一条', async t => {
  const page = fixture(t, legacy(1, 'First') + legacy(2, 'Second') + legacy(3, 'Third'), {
    translate(item) {
      if (item.id === '1') throw new Error('offline')
      return '译文'
    }
  })
  page.click('译读本帖')
  await until(() => page.buttons('恢复').length, '请求失败后应自动暂停')
  page.scroll()
  await delay(120)
  assert.deepEqual(page.ids(), ['1', '2'])
  assert.equal(page.buttons('重试').length, 1)
  page.click('恢复')
  await until(() => page.ids().length === 3, '恢复后应处理下一条')
  assert.deepEqual(page.ids(), ['1', '2', '3'])
})

test('主帖滚出虚拟列表后仍处理新回复，跳过无正文和已处理的内容', async t => {
  const page = fixture(t, '<ul>' + modern(1, 'First') + modern(2, 'Reply') + '</ul>')
  page.click('译读本帖')
  await until(() => page.ids().length === 2, '应译读主帖及回复')
  const list = page.doc.querySelector('ul')
  list.innerHTML = modern(2, 'Reply') + modern(3, '👍 @demo https://example.com') +
    modern(4, '中文评论') + modern(5, 'Next reply')
  await until(() => page.ids().includes('5'), '应处理动态加载的可见回复')
  assert.deepEqual(page.ids(), ['1', '2', '5'])
  assert.equal(page.context('5').thread, 'First')
  assert.equal(page.context('5').parent, undefined)
  list.insertAdjacentHTML('beforeend', '<li><h2>Discover more</h2></li>' + modern(6, 'Other'))
  await delay(180)
  list.innerHTML = modern(7, 'More recommendations')
  await delay(180)
  assert.deepEqual(page.ids(), ['1', '2', '5'])
})

test('主帖移除后，同一回复链优先使用可见上文并保留引用', async t => {
  const page = fixture(t, '<ul>' + modern(1, 'Topic') + modern(2, 'Parent') + '</ul>')
  page.click('译读本帖')
  await until(() => page.ids().includes('2'), '应译读上文')
  const child = modern(3, 'Child').replace('</article>',
    '<div role="link" data-href="/user/status/8"><div data-testid="tweetText">Quote</div></div></article>')
  page.doc.querySelector('ul').innerHTML = (modern(2, 'Parent') + child).replace('</li><li>', '')
  await until(() => page.ids().includes('3'), '应译读链内回复')
  assert.equal(page.context('3').parent, 'Parent')
  assert.equal(page.context('3').quote, 'Quote')
  assert.equal(page.context('3').thread, undefined)
})

test('暂停时展开的主帖更新语境，恢复后只携带限定长度的正文', async t => {
  const page = fixture(t, '<section>' + legacy(1, 'Short') + '</section>')
  page.click('译读本帖')
  page.click('暂停')
  const expanded = 'Expanded '.repeat(210)
  page.doc.querySelector('[data-testid=tweetText]').textContent = expanded
  await until(() => page.calls.some(call => call.item.text === expanded.trim()), '应识别展开的正文')
  page.doc.querySelector('section').innerHTML = legacy(2, 'When?')
  page.click('恢复')
  await until(() => page.ids().includes('2'), '应译读新回复')
  assert.deepEqual(page.ids(), ['2'])
  assert.equal(page.context('2').thread, expanded.slice(0, 1800))
  assert.equal(page.context('2').parent, undefined)
})
