import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {setTimeout as delay} from 'node:timers/promises'
import {JSDOM} from 'jsdom'

const source = file => readFileSync(new URL('../extension/' + file,import.meta.url),'utf8')
const legacy = (id, text) => `<article data-testid="tweet"><a href="/user/status/${id}"><time></time></a><div data-testid="tweetText">${text}</div></article>`
const modern = (id, text) => `<li><div role="article" data-href="/user/status/${id}"><article role="none"><div dir="auto" class="whitespace-pre-wrap" lang="en">${text}</div></article></div></li>`

function fixture(t, html, path = '/home') {
  const {window} = new JSDOM('<main>' + html + '</main>',{url:'https://x.com' + path,runScripts:'outside-only'})
  t.after(() => window.close())
  const reader = window.eval(source('extract.js') + '\n;xReader')
  const nodes = () => [...window.document.querySelectorAll(reader.units)]
  return {reader, nodes, window, doc:window.document}
}

test('新版页面提取简介、推文、表情、换行，过滤展开按钮', t => {
  const {reader,nodes} = fixture(t,'<div class="profile-avatar-size"><div class="whitespace-pre-wrap" dir="auto">Bio</div></div>' +
    modern(42,'Hello<br><img alt="🌎"><button>Show more</button>'),'/Alice')
  const [bio,post] = nodes().map(reader.describe)
  assert.equal(bio.id,'alice')
  assert.equal(bio.kind,'bio')
  assert.equal(post.id,'42')
  assert.equal(post.text,'Hello\n🌎')
})

test('滚动信息流的上一条不是上文，引用提供独立参考', t => {
  const {reader,nodes} = fixture(t,legacy(1,'unrelated') + legacy(2,'Comment').replace('</article>',
    '<div role="link"><div data-testid="tweetText">Quote</div></div></article>'))
  const [,comment,quote] = nodes()
  assert.equal(reader.contextFor(comment).quote,'Quote')
  assert.equal(reader.contextFor(comment).parent,undefined)
  assert.equal(reader.describe(quote).kind,'quote')
})

test('在详情中识别直接回复和同一讨论的主帖', t => {
  const {reader,nodes} = fixture(t,modern(1,'Parent') + modern(2,'Child'),'/user/status/1')
  assert.equal(reader.contextFor(nodes()[1]).parent,'Parent')
  const old = fixture(t,[legacy(1,'Topic'),legacy(2,'Reply')].map(s=>'<div data-testid="cellInnerDiv">'+s+'</div>').join(''),'/user/status/1')
  assert.equal(old.reader.contextFor(old.nodes()[1]).thread,'Topic')
})

test('划词仅取目标文本和附近语境，重复词定位正确，编辑区不处理', t => {
  const {reader,doc} = fixture(t,'<p>Agent vs Agent in AI</p><div contenteditable="true">secret</div>')
  const range = doc.createRange()
  const text = doc.querySelector('p').firstChild
  range.setStart(text,9)
  range.setEnd(text,14)
  const item = reader.selection(range,range.toString())
  assert.equal(item.text,'Agent')
  assert.equal(item.context.before,'Agent vs ')
  assert.equal(item.context.after,' in AI')
  range.selectNodeContents(doc.querySelector('[contenteditable]'))
  assert.equal(reader.selection(range,'secret'),null)
})

test('自动恢复、节点复用、异步过期响应和动态新增都只读取缓存', async t => {
  const {doc,window} = fixture(t,legacy(1,'Old'))
  const calls = []
  const pending = Promise.withResolvers()
  const shadows = new Map()
  const attach = window.Element.prototype.attachShadow
  window.Element.prototype.attachShadow = function (options) {
    const shadow = attach.call(this, options)
    shadows.set(this,shadow)
    return shadow
  }
  window.CSSStyleSheet.prototype.replaceSync = () => {}
  let notify
  window.chrome = {runtime:{onMessage:{addListener(fn){notify=fn}},async sendMessage(message){
    if (message.type === 'appearance') return {ok:true,appearance:'auto'}
    calls.push(message.type)
    if (message.item.text === 'Old') return pending.promise
    return {ok:true,value:message.item.text==='Changed'?'已保存':undefined}
  }}}
  window.eval(JSON.parse(source('manifest.json')).content_scripts[0].js.map(source).join('\n;'))
  doc.querySelector('[data-testid=tweetText]').textContent = 'Changed'
  doc.querySelector('main').insertAdjacentHTML('beforeend',legacy(2,'Other'))
  await delay(130)
  pending.resolve({ok:true,value:'过期'})
  await delay(10)
  const hosts = [...doc.querySelectorAll('x-reader-ui')]
  assert.equal(hosts.length,2)
  assert.equal(shadows.get(hosts[0]).querySelector('.result').textContent,'已保存')
  assert.equal(shadows.get(hosts[1]).querySelector('.result').textContent,'')
  notify({type:'cleared'})
  assert.equal(doc.querySelectorAll('x-reader-ui').length,2)
  assert.equal(shadows.get(doc.querySelector('x-reader-ui')).querySelector('.result').textContent,'')
  assert.ok(calls.length>=3 && calls.every(type=>type==='read'))
})

test('主帖仍在页面时，推荐区的手动翻译和划词也不带入讨论上文', t => {
  const {reader,nodes,doc} = fixture(t,'<ul>' + modern(1,'Topic') + modern(2,'Reply') +
    '<li><h2>Recommended</h2></li>' + modern(3,'Other') + '</ul>', '/user/status/1')
  const [topic,reply,other] = nodes()
  const scope = reader.discussion(topic)
  assert.equal(reader.contextFor(reply).parent,'Topic')
  assert.deepEqual({...reader.contextFor(other)}, {})
  const range = doc.createRange()
  range.selectNodeContents(other)
  assert.deepEqual({...reader.selection(range,'Other',scope).context}, {})
})

test('X 只切回中文原帖，支持动态加载和节点复用，保留用户手动选择', async t => {
  const body = (language, original = false) => `<div><div>
    ${original ? '' : '<span>Translated from ' + language + '</span>'}
    <button type="button"><span>${original ? 'Show translation' : 'Show original'}</span></button>
    </div><button aria-label="About automatic translation"></button></div>
    <div dir="auto" class="whitespace-pre-wrap" ${original ? 'lang="zh"' : ''}>${original ? '今天发布了新模型' : 'A translated post'}</div>`
  const post = (id, ...args) => `<li data-href="/user/status/${id}"><article>${body(...args)}</article></li>`
  const {window,doc} = fixture(t, '<ul>' + post(1,'Chinese') + post(2,'French') +
    modern(3, 'Translated from Chinese<button>Show original</button>') + post(4,'Chinese',true) + '</ul>')
  const clicks = []
  doc.addEventListener('click', event => {
    const button = event.target.closest('button')
    const root = button.closest('article')
    clicks.push([root.parentElement.dataset.href, button.textContent])
    root.innerHTML = body('Chinese', button.textContent === 'Show original')
  })
  const calls = []
  window.CSSStyleSheet.prototype.replaceSync = () => {}
  window.chrome = {runtime:{onMessage:{addListener(){}}, async sendMessage({type,item}) {
    if (type !== 'appearance') calls.push([type,item.id])
    return {ok:true}
  }}}
  window.eval(JSON.parse(source('manifest.json')).content_scripts[0].js.map(source).join('\n;'))
  await delay(120)
  assert.deepEqual(clicks, [['/user/status/1','Show original']])
  const first = doc.querySelector('article')
  assert.ok(first.querySelector('[lang=zh] + x-reader-ui'))
  first.querySelector('button span').click()
  doc.querySelector('li:last-child button span').click()
  doc.querySelector('ul').insertAdjacentHTML('beforeend',post(5,'Chinese'))
  await delay(120)
  assert.deepEqual(clicks.slice(1), [
    ['/user/status/1','Show translation'], ['/user/status/4','Show translation'], ['/user/status/5','Show original']
  ])
  first.parentElement.dataset.href = '/user/status/6'
  await delay(120)
  assert.deepEqual(clicks.slice(4), [['/user/status/6','Show original']])
  assert.deepEqual(calls, [['read','3']])
})
