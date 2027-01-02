import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {JSDOM} from 'jsdom'

const scripts = ['web.js','ui.js','content.js'].map(file =>
  readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8')).join('\n;')

function fixture(t, html) {
  const {window} = new JSDOM(html, {url:'https://docs.example.org/guide', runScripts:'outside-only', pretendToBeVisual:true})
  t.after(() => window.close())
  const doc = window.document
  const messages = [], listeners = new Set(), shadows = new WeakMap()
  const attach = window.Element.prototype.attachShadow
  window.Element.prototype.attachShadow = function (options) {
    const shadow = attach.call(this, options)
    shadows.set(this,shadow)
    return shadow
  }
  window.CSSStyleSheet.prototype.replaceSync = () => {}
  window.Range.prototype.getBoundingClientRect = () => new window.DOMRect(40, 50, 100, 20)
  window.Element.prototype.setPointerCapture = () => {}
  window.Element.prototype.getBoundingClientRect = function () {
    const box = shadows.get(this)?.querySelector('.selection')
    const width = parseFloat(box?.style.width) || 240
    const height = parseFloat(box?.style.height) || 100
    return new window.DOMRect(parseFloat(this.style.left) || 0, parseFloat(this.style.top) || 0, width, height)
  }
  window.chrome = {runtime:{
    onMessage: {addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn)},
    async sendMessage(msg) {
      if (msg.type === 'appearance') return {ok:true, appearance:'light'}
      messages.push(msg)
      return {ok:true, value:msg.type === 'translate' ? '译文' : '解释'}
    }
  }}
  const inject = async () => {
    window.eval(scripts.replaceAll('event.isTrusted','true'))
    await new Promise(resolve => setImmediate(resolve))
  }
  const select = (selector, end) => {
    const range = doc.createRange()
    range.selectNodeContents(doc.querySelector(selector))
    if (end) range.setEndAfter(doc.querySelector(end))
    window.getSelection().removeAllRanges()
    window.getSelection().addRange(range)
    doc.dispatchEvent(new window.KeyboardEvent('keyup', {key:'Shift'}))
  }
  const popup = () => shadows.get(doc.querySelector('x-reader-ui:last-of-type'))
  const click = label => {
    const button = [...popup().querySelectorAll('button')].find(button =>
      (button.getAttribute('aria-label') || button.textContent) === label)
    assert.ok(button, '缺少按钮 ' + label)
    button.click()
  }
  const notify = type => listeners.forEach(fn => fn({type}))
  return {window, doc, messages, listeners, inject, select, popup, click, notify}
}

test('普通网页仅划词，重复注入不叠加，点击后才发送选区和可见段落语境', async t => {
  const page = fixture(t, '<article><div data-testid="tweetText">Not a post</div><p>Agent vs <em>Agent</em> in <b>AI</b><span hidden>secret</span><span style="display:none">hidden</span><textarea>editor</textarea></p></article>')
  await page.inject()
  await page.inject()
  assert.equal(page.listeners.size, 1)
  assert.equal(page.popup(), undefined)
  page.select('em')
  assert.equal(page.messages.length, 0)
  assert.match(page.popup().textContent,/翻译帮我理解/)
  page.click('翻译')
  page.click('帮我理解')
  assert.deepEqual(page.messages.map(m => m.type), ['translate','explain'])
  for (const {item} of page.messages) {
    assert.deepEqual({...item.context}, {before:'Agent vs ',after:' in AI'})
    assert.equal(item.text, 'Agent')
    assert.equal(item.kind, 'selection')
  }
  page.notify('cleared')
  assert.equal(page.popup(), undefined)
  page.select('em')
  assert.ok(page.popup())
  page.notify('disableWeb')
  assert.equal(page.listeners.size, 0)
  page.select('em')
  assert.equal(page.popup(), undefined)
  await page.inject()
  page.select('em')
  assert.ok(page.popup())
})

test('跳过编辑区、密码框、跨编辑区选区，跨段时不附加语境', async t => {
  const page = fixture(t, '<p><b>start</b> <span contenteditable>edit</span> <i>end</i></p><p><u>next</u></p><input type="password">')
  await page.inject()
  page.select('span')
  assert.equal(page.popup(), undefined)
  page.select('b','i')
  assert.equal(page.popup(), undefined)
  page.doc.querySelector('input').focus()
  page.select('i')
  assert.equal(page.popup(), undefined)
  page.doc.querySelector('input').blur()
  page.select('i','u')
  page.click('翻译')
  assert.deepEqual({...page.messages[0].item.context}, {})
})

test('动态加载的段落只取选区前后各 450 字符，Esc 关闭浮窗', async t => {
  const page = fixture(t, '<main></main>')
  await page.inject()
  page.doc.querySelector('main').innerHTML = '<p>' + 'A'.repeat(500) + '<b>phrase</b>' + 'B'.repeat(500) + '</p>'
  page.select('b')
  page.click('帮我理解')
  const {before,after} = page.messages[0].item.context
  assert.equal(before,'A'.repeat(450))
  assert.equal(after,'B'.repeat(450))
  page.doc.dispatchEvent(new page.window.KeyboardEvent('keyup',{key:'Escape'}))
  assert.equal(page.popup(), undefined)
})

test('折叠内容、透明文字和隐藏容器不进入划词语境', async t => {
  const page = fixture(t, '<div>Visible <b>Agent</b><details><summary>More</summary><span>private</span></details><span style="opacity:0">secret</span><span style="content-visibility:hidden">hidden</span> end</div>')
  await page.inject()
  page.select('b')
  page.click('翻译')
  assert.deepEqual({...page.messages[0].item.context}, {before:'Visible ', after:' end'})
})

test('固定浮窗保留译文，点击外部、滚动、调整窗口和再次划词均不替换它', async t => {
  const page = fixture(t, '<p><b>First</b> <i>Second</i></p>')
  const {window, doc} = page
  await page.inject()
  page.select('b')
  page.click('翻译')
  await new Promise(resolve => setImmediate(resolve))
  const first = page.popup()
  const pin = first.querySelector('[aria-label="固定浮窗"]')
  assert.ok(pin)
  assert.equal(pin.getAttribute('aria-pressed'), 'false')
  pin.click()
  assert.equal(pin.getAttribute('aria-pressed'), 'true')
  assert.equal(pin.getAttribute('aria-label'), '取消固定')
  doc.body.dispatchEvent(new window.MouseEvent('pointerdown', {bubbles:true}))
  window.dispatchEvent(new window.Event('scroll'))
  window.dispatchEvent(new window.Event('resize'))
  assert.ok(first.host.isConnected)
  page.select('i')
  assert.equal(doc.querySelectorAll('x-reader-ui').length, 2)
  assert.equal(first.querySelector('.result').textContent, '译文')
  assert.equal(page.messages.length, 1)
  window.dispatchEvent(new window.Event('scroll'))
  assert.equal(page.popup(), first)
  pin.click()
  assert.equal(pin.getAttribute('aria-pressed'), 'false')
  doc.body.dispatchEvent(new window.MouseEvent('pointerdown', {bubbles:true}))
  assert.equal(page.popup(), undefined)
})

test('关闭按钮、Esc、清空缓存和停用网页划词均可关闭固定浮窗', async t => {
  const page = fixture(t, '<p>Text</p>')
  await page.inject()
  for (const close of [
    () => page.click('关闭'),
    () => page.doc.dispatchEvent(new page.window.KeyboardEvent('keyup', {key:'Escape'})),
    () => page.notify('cleared'),
    () => page.notify('disableWeb')
  ]) {
    page.select('p')
    page.click('固定浮窗')
    close()
    assert.equal(page.popup(), undefined)
  }
})

function pointer(target, type, clientX, clientY) {
  const {MouseEvent} = target.ownerDocument.defaultView
  const event = new MouseEvent(type, {clientX, clientY, bubbles:true, composed:true, cancelable:true})
  Object.assign(event, {pointerId:1, isPrimary:true, pointerType:'mouse'})
  target.dispatchEvent(event)
  return event.defaultPrevented
}

test('拖动工具栏后切换任务和异步结果保持位置，浮窗不越过窗口边缘', async t => {
  const page = fixture(t, '<p>Text</p>')
  const {window} = page
  await page.inject()
  page.select('p')
  const shadow = page.popup()
  const {host} = shadow
  const position = () => [parseFloat(host.style.left), parseFloat(host.style.top)]
  const drag = (target, x, y) => {
    const [left, top] = position()
    const prevented = pointer(target, 'pointerdown', left + 10, top + 10)
    pointer(target, 'pointermove', left + 10 + x, top + 10 + y)
    pointer(target, 'pointerup', left + 10 + x, top + 10 + y)
    return prevented
  }
  const tools = shadow.querySelector('.tools')
  const [left, top] = position()
  page.click('翻译')
  assert.equal(drag(tools, 90, 50), true)
  const moved = [left + 90, top + 50]
  assert.deepEqual(position(), moved)
  await new Promise(resolve => setImmediate(resolve))
  page.click('帮我理解')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(position(), moved)
  assert.equal(drag(shadow.querySelector('button'), 20, 20), false)
  assert.equal(drag(shadow.querySelector('.note p'), 20, 20), false)
  assert.deepEqual(position(), moved)
  drag(tools, -2000, -2000)
  assert.deepEqual(position(), [8, 8])
  drag(tools, 2000, 2000)
  assert.deepEqual(position(), [window.innerWidth - 240 - 8, window.innerHeight - 100 - 8])
  page.click('固定浮窗')
  window.innerWidth = 500
  window.innerHeight = 400
  window.dispatchEvent(new window.Event('resize'))
  assert.deepEqual(position(), [252, 292])
})

test('右下角缩放保留左上角和结果，固定多个浮窗后可分别调整尺寸', async t => {
  const page = fixture(t, '<p>Text</p>')
  const {window} = page
  await page.inject()
  page.select('p')
  page.click('翻译')
  const first = page.popup()
  const box = first.querySelector('.selection')
  const handle = box.querySelector('.resize')
  assert.ok(handle, '浮窗缺少右下角缩放手柄')
  const {left, top, right, bottom} = first.host.getBoundingClientRect()
  const size = () => [box.style.width, box.style.height]
  const position = () => [parseFloat(first.host.style.left), parseFloat(first.host.style.top)]
  let captured
  handle.setPointerCapture = id => { captured = id }
  pointer(handle, 'pointerdown', right, bottom)
  assert.equal(captured, 1)
  pointer(handle, 'pointermove', right + 100, bottom + 60)
  pointer(handle, 'pointerup', right + 100, bottom + 60)
  pointer(handle, 'pointermove', right + 200, bottom + 120)
  assert.deepEqual(size(), ['340px', '160px'])
  assert.deepEqual(position(), [left, top])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(first.querySelector('.result').textContent, '译文')
  assert.deepEqual(size(), ['340px', '160px'])
  page.click('帮我理解')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(size(), ['340px', '160px'])
  page.click('固定浮窗')
  page.select('p')
  page.click('固定浮窗')
  const second = page.popup().querySelector('.selection')
  const secondHandle = second.querySelector('.resize')
  const other = page.popup().host.getBoundingClientRect()
  pointer(secondHandle, 'pointerdown', other.right, other.bottom)
  pointer(secondHandle, 'pointermove', other.right + 80, other.bottom + 30)
  pointer(secondHandle, 'pointerup', other.right + 80, other.bottom + 30)
  assert.deepEqual(size(), ['340px', '160px'])
  pointer(handle, 'pointerdown', left + 340, top + 160)
  pointer(handle, 'pointermove', -1000, -1000)
  assert.deepEqual(size(), ['284px', '88px'])
  pointer(handle, 'pointermove', 3000, 3000)
  const maximum = [window.innerWidth - left - 8 + 'px', window.innerHeight - top - 8 + 'px']
  assert.deepEqual(size(), maximum)
  pointer(handle, 'pointercancel', 3000, 3000)
  pointer(handle, 'pointermove', 0, 0)
  assert.deepEqual(size(), maximum)
  assert.deepEqual(position(), [left, top])
  assert.deepEqual([second.style.width, second.style.height], ['320px', '130px'])
  assert.deepEqual(page.messages.map(m => m.type), ['translate', 'explain'])
})

test('同一选区连续固定三个结果，新浮窗避让已固定的窗口，单独关闭或取消固定互不影响', async t => {
  const page = fixture(t, '<p>Agent</p>')
  const {window, doc} = page
  window.Range.prototype.getBoundingClientRect = () => new window.DOMRect(400, 350, 100, 20)
  await page.inject()
  const pinned = []
  for (const action of ['翻译', '帮我理解', '翻译']) {
    page.select('p')
    const current = page.popup()
    page.click(action)
    await new Promise(resolve => setImmediate(resolve))
    const rect = current.host.getBoundingClientRect()
    for (const previous of pinned) {
      const other = previous.host.getBoundingClientRect()
      assert.ok(rect.right <= other.left || rect.left >= other.right ||
        rect.bottom <= other.top || rect.top >= other.bottom, '新浮窗遮挡了已固定的结果')
    }
    current.querySelector('[aria-label="固定浮窗"]').click()
    pinned.push(current)
  }
  const [first, second, third] = pinned
  assert.equal(doc.querySelectorAll('x-reader-ui').length, 3)
  assert.equal(first.querySelector('.result').textContent, '译文')
  assert.equal(second.querySelector('.note p').textContent, '解释')
  assert.equal(third.querySelector('.result').textContent, '译文')
  second.querySelector('[aria-label="关闭"]').click()
  assert.ok(!second.host.isConnected)
  first.querySelector('[aria-label="取消固定"]').click()
  assert.ok(first.host.isConnected)
  window.dispatchEvent(new window.Event('scroll'))
  assert.ok(!first.host.isConnected)
  assert.ok(third.host.isConnected)
  assert.ok(third.querySelector('[aria-pressed="true"][aria-label="取消固定"]'))
})

test('Esc 先关闭临时浮窗，再按最近操作顺序逐个关闭固定浮窗', async t => {
  const page = fixture(t, '<p><b>First</b> <i>Second</i> <u>Third</u></p>')
  const {window, doc} = page
  await page.inject()
  page.select('b')
  const first = page.popup()
  page.click('固定浮窗')
  page.select('i')
  const second = page.popup()
  page.click('固定浮窗')
  first.querySelector('.body').dispatchEvent(new window.MouseEvent('pointerdown', {
    bubbles:true, composed:true, button:0
  }))
  assert.ok(Number(first.host.style.zIndex) > Number(second.host.style.zIndex))
  page.select('u')
  const temporary = page.popup()
  const escape = () => doc.dispatchEvent(new window.KeyboardEvent('keyup', {key:'Escape'}))
  escape()
  assert.ok(!temporary.host.isConnected)
  assert.ok(first.host.isConnected && second.host.isConnected)
  escape()
  assert.ok(!first.host.isConnected)
  assert.ok(second.host.isConnected)
  escape()
  assert.ok(!second.host.isConnected)
})

test('清空缓存或停用网页划词时移除全部固定和临时浮窗', async t => {
  const page = fixture(t, '<p>Agent</p>')
  await page.inject()
  for (const type of ['cleared', 'disableWeb']) {
    for (let i = 0; i < 2; i++) {
      page.select('p')
      page.click('固定浮窗')
    }
    page.select('p')
    assert.equal(page.doc.querySelectorAll('x-reader-ui').length, 3)
    page.notify(type)
    assert.equal(page.doc.querySelectorAll('x-reader-ui').length, 0)
  }
})

test('固定时原样显示各自的选区，切换任务和页面更新不改变原文，取消固定后隐藏', async t => {
  const page = fixture(t, '<p>Before <b>&lt;em&gt;Agent&lt;/em&gt;</b> after</p><p><i>Tools</i></p>')
  await page.inject()
  page.select('b')
  const first = page.popup()
  assert.equal(first.querySelector('.source').hidden, true)
  page.click('翻译')
  page.click('固定浮窗')
  page.doc.querySelector('b').textContent = 'New content'
  page.select('i')
  const second = page.popup()
  page.click('固定浮窗')
  await new Promise(resolve => setImmediate(resolve))
  const original = first.querySelector('.source p')
  assert.equal(first.querySelector('.source').hidden, false)
  assert.equal(first.querySelector('.source button').hidden, true)
  assert.equal(original.textContent, '<em>Agent</em>')
  assert.equal(original.childElementCount, 0)
  assert.equal(second.querySelector('.source p').textContent, 'Tools')
  assert.equal(page.messages.length, 1)
  page.click('帮我理解')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(second.querySelector('.source p').textContent, 'Tools')
  assert.equal(second.querySelector('.note p').textContent, '解释')
  page.click('取消固定')
  assert.equal(second.querySelector('.source').hidden, true)
  assert.equal(first.querySelector('.source').hidden, false)
  assert.equal(original.textContent, '<em>Agent</em>')
  assert.deepEqual(page.messages.map(m => m.type), ['translate','explain'])
})

test('展开和收起多行原文不请求模型，切换任务保留展开状态', async t => {
  const text = 'Line one\nLine two\nLine three\nLine four'
  const page = fixture(t, '<p>' + text + '</p>')
  await page.inject()
  page.select('p')
  const shadow = page.popup()
  const original = shadow.querySelector('.source p')
  Object.defineProperties(original, {scrollHeight:{value:88}, clientHeight:{value:66}})
  page.click('固定浮窗')
  const toggle = shadow.querySelector('.source button')
  assert.equal(toggle.hidden, false)
  assert.equal(original.textContent, text)
  page.click('展开原文')
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(page.messages.length, 0)
  page.click('翻译')
  page.click('帮我理解')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(shadow.querySelector('.source.full'))
  page.click('收起原文')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  assert.equal(page.messages.length, 2)
})

test('中文选区只提供解读，在同一段里单独选中英文仍可翻译', async t => {
  const page = fixture(t, '<p lang="zh">今天测试了 <b>Alpha Pro</b> 的新功能。</p>')
  await page.inject()
  page.select('p')
  const visible = () => [...page.popup().querySelectorAll('button')].filter(button => !button.closest('[hidden]'))
  assert.ok(!visible().some(button => button.textContent === '翻译'))
  page.click('帮我理解')
  page.select('b')
  assert.ok(visible().some(button => button.textContent === '翻译'))
  page.click('翻译')
  assert.deepEqual(page.messages.map(m => [m.type, m.item.text]), [['explain','今天测试了 Alpha Pro 的新功能。'], ['translate','Alpha Pro']])
})
