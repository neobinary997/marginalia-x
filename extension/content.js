(() => {
  const onX = /^https:\/\/(www\.)?(x|twitter)\.com\//.test(location.href)
  // A dynamic registration and immediate activation can meet on a loading tab.
  if (globalThis.readerActive === true || (onX && typeof createReadingMode !== 'function')) return
  const {units, article, describe, contextFor, selection} = onX ? xReader : {selection: webSelection}
  const controller = new AbortController()
  const {signal} = controller
  let enabled = onX
  globalThis.readerActive = true
  const {styles, icon, iconButton, place} = xReaderUI
  const panels = new Map()
  let floating
  // Insertion order tracks the stacking order of pinned windows.
  const pinned = new Map()
  let scanTimer
  let appearance = 'auto'
  let openedMenu

  const reading = onX ? createReadingMode(panels, themeFor, dismiss) : null

  async function send(message) {
    let response
    try {
      response = await chrome.runtime.sendMessage(message)
    } catch {
      throw new Error('扩展连接已断开，请刷新页面。')
    }
    if (!response?.ok) throw new Error(response?.error || '操作失败，请重试。')
    return response
  }

  function element(tag, className, text) {
    const el = document.createElement(tag)
    if (className) el.className = className
    if (text) el.textContent = text
    return el
  }

  function isEnglish(text, lang) {
    if (lang && !/^(en|und|mul)(-|$)/i.test(lang)) return false
    // Compare words, not Latin letters: a few long product names can
    // otherwise outweigh the surrounding Chinese sentence.
    const body = text.replace(/https?:\/\/\S+|@\w+/gi, '')
    const words = body.match(/[a-z]+/gi)?.length || 0
    const other = body.replace(/\p{Script=Latin}/gu, '').match(/\p{L}/gu)?.length || 0
    return words > other
  }

  function panel(item, node, rect, anchor = node) {
    const popup = !node
    const lang = node?.lang
    const translatable = isEnglish(item.text, lang)
    const host = document.createElement('x-reader-ui')
    const shadow = host.attachShadow({mode: 'closed'})
    shadow.adoptedStyleSheets = [styles]
    const box = element('section', popup ? 'popup selection' : 'inline')
    box.lang = 'zh-CN'
    const bar = element('div', 'tools')
    const result = element('div', 'result')
    const error = element('div', 'error')
    const note = element('div', 'note')
    const detail = element('div', 'error')
    const explanationText = element('p')
    const header = element('header')
    const title = element('strong')
    title.append(icon('explain'), 'AI 解读')
    header.append(title, element('small', '', '仅供参考'))
    note.append(header, explanationText, detail)
    note.setAttribute('aria-live', 'polite')
    result.setAttribute('aria-live', 'polite')
    error.setAttribute('role', 'status')
    shadow.append(box)
    for (const event of ['click', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'keydown', 'keyup']) {
      box.addEventListener(event, e => e.stopPropagation())
    }

    let value = ''
    let closed = false
    let busy = false
    let checked = false
    let entry
    let sequence = 0
    let message = ''
    let selectedTask
    const explanation = {value: '', warning: '', busy: false, open: false}
    function button(parent, action, symbol, label) {
      const el = element('button')
      el.type = 'button'
      if (symbol) el.append(icon(symbol))
      if (label) el.append(label)
      el.addEventListener('click', event => {
        event.preventDefault()
        if (event.isTrusted) action()
      })
      parent.append(el)
      return el
    }

    function updateEntry() {
      if (node && reading.available(node)) {
        if (!entry) {
          entry = button(bar, () => reading.start(node), 'lines', '译读本帖')
          entry.title = '随滚动翻译本帖及回复，每批最多 20 条，缓存不占额度'
        }
      } else {
        entry?.remove()
        entry = undefined
      }
    }

    function payload() {
      return node ? {...item, context: contextFor(node, reading.scope)} : item
    }

    async function explain(force = false) {
      if (explanation.busy) return
      explanation.busy = explanation.open = true
      explanation.warning = ''
      render()
      try {
        const response = await send({type: 'explain', item: payload(), force})
        explanation.value = response.value
        explanation.warning = response.warning
      } catch (e) {
        explanation.warning = e.message
      }
      explanation.busy = false
      if (host.isConnected && (!node || same(describe(node), item))) render()
    }

    const translate = button(bar, () => {
      if (popup) selectedTask = selectedTask === 'translate' ? null : 'translate'
      if (!value && !busy && (!popup || selectedTask)) return load(true)
      if (!popup) closed = !closed
      render()
    }, 'translate')
    translate.hidden = !translatable
    const translateLabel = element('span')
    translate.append(translateLabel)
    const arrow = icon('chevron')
    if (!popup) translate.append(arrow)

    const interpret = button(bar, () => {
      if (popup) selectedTask = selectedTask === 'explain' ? null : 'explain'
      if (!explanation.value && !explanation.busy && (!popup || selectedTask)) return explain()
      if (!popup) explanation.open = !explanation.open
      render()
    }, 'explain')
    const interpretLabel = element('span')
    interpret.append(interpretLabel)
    interpret.title = '用 AI 解释术语和语境，未缓存时会单独请求模型'

    const extras = element('div', 'extras')
    extras.hidden = true
    function closeMenu() {
      extras.hidden = true
      more.setAttribute('aria-expanded', 'false')
      if (openedMenu?.host === host) openedMenu = undefined
    }
    function toggleMenu() {
      if (!extras.hidden) return closeMenu()
      openedMenu?.close()
      extras.replaceChildren()
      if (value && !busy) button(extras, () => {
        closeMenu()
        more.focus()
        load(true, true)
      }, 'refresh', '重新翻译')
      if (explanation.value && !explanation.busy) button(extras, () => {
        closeMenu()
        more.focus()
        explain(true)
      }, 'explain', '重新解读')
      openedMenu = {host, close: closeMenu}
      extras.hidden = false
      more.setAttribute('aria-expanded', 'true')
      extras.firstElementChild?.focus()
    }
    let more
    if (!popup) {
      more = button(bar, toggleMenu)
      iconButton(more, 'more', '更多操作')
      more.setAttribute('aria-expanded', 'false')
      bar.addEventListener('click', event => {
        if (!more.contains(event.target) && !extras.hidden) closeMenu()
      })
    }
    const settings = button(bar, () => send({type: 'settings'}).catch(e => {
      if (popup && selectedTask === 'explain') explanation.warning = e.message
      else message = e.message
      render()
    }), null, '设置')

    let output, refresh, keepPosition
    if (popup) {
      output = element('div', 'output')
      const body = element('div', 'body')
      const source = element('div', 'source')
      const original = element('p')
      original.dir = 'auto'
      source.hidden = true
      source.append(element('span', '', '原文'), original)
      const toggle = button(source, () => {
        source.classList.toggle('full')
        keepPosition()
      }, 'chevron')
      function sizeSource() {
        if (source.hidden) return
        const full = source.classList.contains('full')
        toggle.hidden = !full && original.scrollHeight <= original.clientHeight
        toggle.setAttribute('aria-expanded', String(full))
        toggle.title = full ? '收起原文' : '展开原文'
        toggle.setAttribute('aria-label', toggle.title)
      }
      output.append(result, note)
      refresh = button(output, () => selectedTask === 'translate' ? load(true, !!value) : explain(!!explanation.value))
      body.append(bar, source, output, error)
      box.append(body)
      const clamp = xReaderUI.movable(host, box, bar, sizeSource)
      keepPosition = () => {
        sizeSource()
        clamp()
      }
      const pin = button(bar, () => {
        const fixing = !pinned.has(host)
        source.hidden = !fixing
        toggle.hidden = true
        source.classList.remove('full')
        original.textContent = fixing ? item.text : ''
        if (fixing) {
          if (!box.classList.contains('detached')) {
            sizeSource()
            placeNearSelection()
          }
          pinned.set(host, floating)
          floating = undefined
          stackPinned()
        } else {
          dismiss()
          floating = pinned.get(host)
          pinned.delete(host)
          host.style.zIndex = '2147483647'
        }
        keepPosition()
        pin.setAttribute('aria-pressed', String(fixing))
        pin.title = fixing ? '取消固定' : '固定浮窗'
        pin.setAttribute('aria-label', pin.title)
      })
      iconButton(pin, 'pin', '固定浮窗')
      pin.classList.add('pin')
      pin.setAttribute('aria-pressed', 'false')
      iconButton(button(bar, closePopup), 'close', '关闭')
      box.addEventListener('keyup', event => {
        if (event.key === 'Escape') escapePopup()
      })
    } else {
      box.append(result, bar, extras, error, note)
    }

    function closePopup() {
      if (pinned.has(host)) dismissPinned(host)
      else if (floating?.host === host) dismiss()
    }

    function placeNearSelection() {
      place(host, box, rect, onX ? anchor.closest(units) : null,
        Array.from(pinned.keys(), other => other.getBoundingClientRect()))
    }

    function render() {
      const showingNote = popup ? selectedTask === 'explain' : explanation.open
      const showingTranslation = popup ? selectedTask === 'translate' : !closed
      result.textContent = showingTranslation ? value : ''
      error.textContent = !popup || showingTranslation ? message : ''
      note.hidden = !showingNote
      explanationText.textContent = explanation.busy ? '解读中…' : explanation.value
      detail.textContent = explanation.warning
      settings.hidden = !error.textContent && !(showingNote && explanation.warning)
      if (popup) {
        translateLabel.textContent = busy ? '翻译中…' : '翻译'
        interpretLabel.textContent = '帮我理解'
        translate.setAttribute('aria-pressed', String(showingTranslation))
        interpret.setAttribute('aria-pressed', String(showingNote))
        box.classList.toggle('expanded', !!selectedTask)
        output.hidden = !selectedTask
        result.hidden = !showingTranslation
        result.classList.toggle('short', value.length <= 24)
        if (showingTranslation && busy && !value) result.textContent = '翻译中…'
        const current = showingNote ? explanation : {value, busy}
        refresh.hidden = current.busy
        iconButton(refresh, 'refresh', (current.value ? '重新' : '重试') + (showingNote ? '解读' : '翻译'))
        if (box.classList.contains('detached')) keepPosition()
        else placeNearSelection()
        return
      }
      const partial = node.querySelector('button, [data-testid="tweet-text-show-more-link"]')
      translate.className = 'primary'
      translate.disabled = busy
      translateLabel.textContent = busy ? '翻译中…' : value ? (closed ? '展开译文' : '译文')
        : message ? '重试' : partial ? '翻译可见部分' : '翻译成中文'
      arrow.style.display = value && !busy ? '' : 'none'
      translate.setAttribute('aria-expanded', String(!!value && !closed))
      translate.setAttribute('aria-label', value && !closed && !busy ? '收起译文' : translateLabel.textContent)
      interpretLabel.textContent = explanation.busy ? '解读中…'
        : explanation.value ? (showingNote ? '收起解读' : '展开解读')
        : explanation.warning ? '重试解读' : '帮我理解'
      interpret.disabled = explanation.busy
      interpret.setAttribute('aria-expanded', String(showingNote))
      more.hidden = (!value || busy) && (!explanation.value || explanation.busy)
      updateEntry()
    }

    async function load(active, force = false) {
      if (!translatable || (node && node.lang !== lang)) return {}
      const token = ++sequence
      if (active) {
        busy = true
        message = ''
        render()
      }
      let response
      try {
        response = await send({type: active ? 'translate' : 'read', item: active ? payload() : item, force})
      } catch (e) {
        response = {warning: e.message}
      }
      if (!host.isConnected || sequence !== token) return response
      checked = true
      busy = false
      if (response.value) {
        value = response.value
        closed = false
      }
      message = response.warning || ''
      render()
      if (node) reading.schedule()
      return response
    }

    function refreshTheme() {
      // Inline typography must still contrast with X if a floating theme is forced.
      const color = getComputedStyle((onX && anchor.closest(units)) || anchor).color
      const pageTheme = themeFromColor(color)
      const theme = appearance === 'auto' ? pageTheme : appearance
      if (node) host.style.color = color
      box.dataset.theme = popup ? theme : pageTheme
      note.dataset.theme = theme
    }
    box.addEventListener('keydown', event => {
      if (event.key !== 'Escape') return
      if (!popup && !extras.hidden) {
        closeMenu()
        more.focus()
      }
    })
    if (popup) {
      box.setAttribute('role', 'dialog')
      box.setAttribute('aria-label', '旁译 · 划词翻译与解读')
      Object.assign(host.style, {position: 'fixed', zIndex: '2147483647', width: 'max-content'})
      document.body.append(host)
    } else {
      box.addEventListener('focusout', e => {
        if (!box.contains(e.relatedTarget)) closeMenu()
      })
      node.after(host)
      reading.observe(node, item)
      if (translatable) load(false)
    }
    refreshTheme()
    render()
    return {host, item, lang, updateEntry, refreshTheme, keepPosition,
      ready: () => checked && !busy && !value && node.lang === lang, translate: () => load(true)}
  }

  function same(a, b) {
    return a && b && a.kind === b.kind && a.id === b.id && a.text === b.text
  }

  const dirty = new Set()
  const changedPosts = new Set()
  function flush() {
    scanTimer = null
    for (const root of changedPosts) {
      if (root.isConnected) xReader.preferOriginal(root)
    }
    changedPosts.clear()
    for (const [node, current] of panels) {
      if (!node.isConnected || !node.matches(units) || node.nextElementSibling !== current.host) {
        if (openedMenu?.host === current.host) openedMenu.close()
        reading.unobserve(node)
        current.host.remove()
        panels.delete(node)
        if (node.isConnected && node.matches(units)) dirty.add(node)
      }
    }
    for (const node of dirty) {
      if (!node.isConnected || !node.matches(units)) continue
      const item = describe(node)
      const current = panels.get(node)
      if (same(current?.item, item) && current.lang === node.lang) {
        current.updateEntry()
        continue
      }
      reading.unobserve(node)
      if (current && openedMenu?.host === current.host) openedMenu.close()
      current?.host.remove()
      panels.delete(node)
      if (item) panels.set(node, panel(item, node))
    }
    dirty.clear()
    reading.schedule()
  }

  function collect(root) {
    if (root.matches?.(article)) changedPosts.add(root)
    root.querySelectorAll?.(article).forEach(post => changedPosts.add(post))
    if (root.matches?.(units)) dirty.add(root)
    root.querySelectorAll?.(units).forEach(node => dirty.add(node))
  }
  const observer = new MutationObserver(changes => {
    let removed = false
    for (const change of changes) {
      const element = change.target.nodeType === 1 ? change.target : change.target.parentElement
      if (!element) continue
      const post = element.closest(article)
      if (post) changedPosts.add(post)
      for (const child of change.addedNodes) if (child.nodeType === 1) collect(child)
      if (change.removedNodes.length) removed = true
      const unit = element.closest(units)
      if (unit) dirty.add(unit)
      else if (change.type === 'attributes' || [...change.addedNodes].some(n => n.nodeName === 'A' || n.nodeName === 'TIME')) {
        collect(post || element)
      }
    }
    if ((dirty.size || changedPosts.size || removed) && !scanTimer) scanTimer = setTimeout(flush, 55)
  })
  if (onX) {
    document.addEventListener('click', xReader.rememberChoice, {capture: true, signal})
    observer.observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['data-href', 'href', 'lang', 'data-testid']
    })
    collect(document)
    flush()
  }

  function dismiss() {
    floating?.host.remove()
    floating = undefined
  }

  function stackPinned() {
    // Do not reparent the host: doing so loses focus and pointer capture.
    let z = 2147483647 - pinned.size
    for (const host of pinned.keys()) host.style.zIndex = String(z++)
  }

  function dismissPinned(host) {
    pinned.delete(host)
    host.remove()
  }

  function escapePopup() {
    if (floating) dismiss()
    else if (pinned.size) dismissPinned([...pinned.keys()].at(-1))
  }

  function dismissAll() {
    dismiss()
    for (const host of pinned.keys()) host.remove()
    pinned.clear()
  }

  // X's chosen theme can differ from the OS theme used by the toolbar.
  function themeFromColor(color) {
    const rgb = color.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/)
    if (!rgb) return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    const [, r, g, b] = rgb
    return r * 0.21 + g * 0.72 + b * 0.07 > 155 ? 'dark' : 'light'
  }

  function themeFor(el) {
    return appearance === 'auto' ? themeFromColor(getComputedStyle(el).color) : appearance
  }

  function updateThemes() {
    for (const current of panels.values()) current.refreshTheme()
    floating?.refreshTheme()
    for (const popup of pinned.values()) popup.refreshTheme()
    reading?.refreshTheme()
  }
  const themeObserver = new MutationObserver(updateThemes)
  for (const el of [document.documentElement, document.body]) {
    themeObserver.observe(el, {attributes:true, attributeFilter:['style','class','data-theme']})
  }
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener('change', updateThemes, {signal})

  function showSelection() {
    if (!enabled || signal.aborted) return
    const selected = getSelection()
    const text = selected?.toString().trim()
    if (!text || !selected.rangeCount || selected.isCollapsed) return
    const range = selected.getRangeAt(0)
    const item = selection(range, text, reading?.scope)
    if (!item) return
    dismiss()
    const start = range.startContainer
    floating = panel(item, null, range.getBoundingClientRect(), start.nodeType === 1 ? start : start.parentElement)
  }
  document.addEventListener('pointerdown', e => {
    if (openedMenu && e.target !== openedMenu.host) openedMenu.close()
    if (e.target !== floating?.host) dismiss()
    const popup = pinned.get(e.target)
    if (popup && pinned.size > 1) {
      pinned.delete(e.target)
      pinned.set(e.target, popup)
      stackPinned()
    }
  }, {capture: true, signal})
  document.addEventListener('pointerup', e => {
    // A selection can survive a click on any of our closed shadow roots.
    if (e.button === 0 && e.target.localName !== 'x-reader-ui') requestAnimationFrame(showSelection)
  }, {capture: true, signal})
  document.addEventListener('keyup', e => {
    if (e.key === 'Escape') escapePopup()
    else if (e.key === 'Shift') showSelection()
  }, {signal})
  window.addEventListener('scroll', dismiss, {passive: true, signal})
  window.addEventListener('resize', () => {
    dismiss()
    for (const popup of pinned.values()) popup.keepPosition()
  }, {signal})
  let appearanceUpdated = false
  function setAppearance(value) {
    const next = value === 'light' || value === 'dark' ? value : 'auto'
    if (next === appearance) return
    appearance = next
    updateThemes()
  }
  function disableWeb() {
    if (onX || signal.aborted) return
    controller.abort()
    themeObserver.disconnect()
    chrome.runtime.onMessage.removeListener(receive)
    dismissAll()
    globalThis.readerActive = false
  }
  function receive(message) {
    if (message.type === 'disableWeb') return disableWeb()
    if (message.type === 'appearance') {
      appearanceUpdated = true
      return setAppearance(message.appearance)
    }
    if (message.type !== 'cleared') return
    openedMenu?.close()
    reading?.exit()
    dismissAll()
    if (!onX) return
    for (const current of panels.values()) current.host.remove()
    panels.clear()
    collect(document)
    flush()
  }
  chrome.runtime.onMessage.addListener(receive)
  send({type:'appearance'}).then(response => {
    enabled = true
    if (!appearanceUpdated) setAppearance(response.appearance)
  }).catch(disableWeb)
})()
