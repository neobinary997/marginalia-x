// Shared only between the two content scripts in Chrome's isolated world.
const xReader = (() => {
  const tweet = ':is([data-testid="tweetText"], article div[lang].whitespace-pre-wrap[dir="auto"])'
  const bio = ':is([data-testid="UserDescription"], main [class*="profile-avatar-size"] > div.whitespace-pre-wrap[dir="auto"])'
  const article = 'article'
  const units = tweet + ', ' + bio
  const status = /\/(?:[\w]+|i\/web)\/status\/(\d+)/
  const pathId = path => path.match(status)?.[1]
  const mainColumn = '[data-testid="primaryColumn"], main'
  const contextLimit = 1800

  function postPath(root) {
    return root?.dataset.href || root?.parentElement?.dataset.href ||
      root?.querySelector('a[href*="/status/"]:is(:has(time),[id$="-time"],.active)')?.pathname || ''
  }
  const postId = root => pathId(postPath(root))

  // X removes lang from the translated body. Look for its own controls
  // outside the text, never a "Show original" string in the post itself.
  const settings = 'button[aria-label="About automatic translation"]'
  const handled = new WeakMap()
  function preferOriginal(root) {
    const gear = root.querySelector(settings)
    if (!gear) return
    const id = postId(root)
    if (!id || handled.get(root) === id) return
    const button = gear.previousElementSibling?.querySelector(':scope > button')
    const body = gear.parentElement.nextElementSibling
    if (!body?.matches('div.whitespace-pre-wrap[dir="auto"], [data-testid="tweetText"]') ||
        gear.closest(units) || button?.textContent.trim() !== 'Show original' ||
        button.previousElementSibling?.textContent.trim() !== 'Translated from Chinese') return
    handled.set(root, id)
    button.click()
  }

  function rememberChoice(event) {
    const button = event.target.closest?.('button')
    if (!button?.parentElement.nextElementSibling?.matches(settings) ||
        button.textContent.trim() !== 'Show translation') return
    const root = button.closest(article)
    if (root) handled.set(root, postId(root))
  }

  function plain(element) {
    if (!element) return ''
    const clone = element.cloneNode(true)
    clone.querySelectorAll('x-reader-ui, button, [data-testid="tweet-text-show-more-link"], [aria-hidden="true"]:not(img)').forEach(el => el.remove())
    clone.querySelectorAll('img[alt]').forEach(el => el.replaceWith(el.alt))
    clone.querySelectorAll('br').forEach(el => el.replaceWith('\n'))
    return clone.textContent.trim()
  }

  function describe(node) {
    const text = plain(node)
    if (!text) return null
    if (node.matches(bio)) {
      const profile = node.closest('[data-testid="UserCell"]')?.querySelector('a[href^="/"]')?.pathname
        || location.pathname
      return {kind: 'bio', id: profile.split('/')[1].toLowerCase() || profile, text}
    }
    const root = node.closest(article)
    const quoted = root && root.querySelector(tweet) !== node
    const card = node.closest('[role="link"], [data-href*="/status/"]')
    const quoteId = card && root?.contains(card) ? postId(card) : null
    const id = postId(root)
    if (quoteId) return {kind: 'post', id: quoteId, text}
    if (quoted) return {kind: 'quote', id: id || location.pathname, text}
    return {kind: 'post', id: id || location.pathname, text}
  }

  // New X groups a reply chain in a single list item under the focal post.
  function chainParent(root, list, focused) {
    const group = root.closest('li')
    if (!group || group.parentElement !== list) return ''
    const chain = [...group.querySelectorAll(article)]
    const offset = chain.indexOf(root)
    if (offset > 0) return plain(chain[offset - 1].querySelector(tweet))
    if (focused && offset === 0 && group !== focused.closest('li')) return plain(focused.querySelector(tweet))
    return ''
  }

  // A sibling in the feed is not evidence of a reply. Restrict inference to
  // the open thread and its visible author links, never a random previous post.
  function parentText(root, context, scope) {
    const thread = pathId(location.pathname)
    const column = root.closest(mainColumn)
    if (!thread || !column) return ''
    const timeline = root.closest('section, [role=region]') || column
    const posts = [...timeline.querySelectorAll(article)]
    const focused = posts.find(el => postId(el) === thread)
    if (!focused) {
      if (scope?.id !== thread || !postId(root) || !discussionPosts(scope).has(root.querySelector(tweet))) return ''
      const parent = chainParent(root, scope.list)
      if (parent) return parent
      // A recycled focal post supplies background, not proof of a direct reply.
      if (scope.thread) context.thread = scope.thread
      return ''
    }
    const index = posts.indexOf(root)
    if (focused === root) {
      const previous = posts[index - 1]
      if (previous && postId(previous)) return plain(previous.querySelector(tweet))
      return ''
    }
    if (index <= posts.indexOf(focused)) return ''
    // Apply the same recommendation boundary to manual actions and selections.
    const list = focused.closest(row)?.parentElement
    if (list && !discussionPosts({id:thread, list}).has(root.querySelector(tweet))) return ''
    const parent = chainParent(root, focused.closest('li')?.parentElement, focused)
    if (parent) return parent
    const handle = postPath(focused).split('/')[1]
    if (!handle) return ''
    const links = [...root.querySelectorAll('a[href]')]
    const references = links.some(link => !link.closest(tweet + ', [data-testid="User-Name"], [role="link"]')
      && link.pathname.toLowerCase() === '/' + handle.toLowerCase()
      && link.textContent.trim().startsWith('@'))
    const text = plain(focused.querySelector(tweet))
    if (references) return text
    const cell = root.closest('[data-testid="cellInnerDiv"]')
    if (text && cell && focused.closest('[data-testid="cellInnerDiv"]')?.parentElement === cell.parentElement) {
      context.thread = text.slice(0, contextLimit)
    }
    return ''
  }

  function contextFor(node, scope) {
    const root = node.closest(article)
    const context = {}
    if (!root || root.querySelector(tweet) !== node) return context
    const quote = plain(root.querySelectorAll(tweet)[1])
    const parent = parentText(root, context, scope)
    if (quote) context.quote = quote.slice(0, contextLimit)
    if (parent) context.parent = parent.slice(0, contextLimit)
    return context
  }

  function selection(range, text, scope) {
    const start = range.startContainer
    const el = start.nodeType === 1 ? start : start.parentElement
    if (!el || el.closest('input,textarea,[contenteditable]:not([contenteditable="false"]),x-reader-ui')) return null
    const unit = el.closest(units)
    const block = el.closest(units + ',p,li,blockquote,pre,h1,h2,h3,[lang]') || el
    const source = unit && describe(unit)
    const context = unit ? contextFor(unit, scope) : {}
    if (block.contains(range.endContainer) && !block.matches('body,main,html,article')) {
      const paragraph = plain(block)
      const prefix = range.cloneRange()
      prefix.selectNodeContents(block)
      prefix.setEnd(range.startContainer, range.startOffset)
      const position = prefix.toString().trimStart().length
      const offset = paragraph.startsWith(text, position) ? position : paragraph.indexOf(text)
      if (offset !== -1 && paragraph !== text) {
        context.before = paragraph.slice(Math.max(0, offset - 450), offset)
        context.after = paragraph.slice(offset + text.length, offset + text.length + 450)
      }
    }
    return {kind: 'selection', id: source ? source.kind + ':' + source.id : location.pathname, text, context}
  }

  // Bind the session to the actual list. X can recycle the focal article as
  // the reader scrolls, so keeping just that article would lose the replies.
  const row = 'li, [data-testid="cellInnerDiv"]'
  const excluded = 'aside, [data-testid="sidebarColumn"], [aria-hidden="true"], [hidden], [data-testid="placementTracking"]'
  function discussion(node) {
    const id = location.pathname.match(/^\/(?:\w+|i\/web)\/status\/(\d+)\/?$/)?.[1]
    const root = node.closest(article)
    if (!id || !root || !root.closest(mainColumn) || node.closest(excluded) ||
        postId(root) !== id || root.querySelector(tweet) !== node) return
    const list = (root.closest(row) || root).parentElement
    return {id, list, thread: plain(node).slice(0, contextLimit)}
  }

  function discussionPosts(scope) {
    const {id, list} = scope
    const elements = [...list.querySelectorAll('article, h2, [role="heading"]')]
    const focus = elements.findIndex(el => el.matches(article) && postId(el) === id)
    const posts = new Set()
    // Once the recommendations heading scrolls out of the virtual list, do
    // not mistake the remaining recommendations for newly loaded replies.
    if (focus < 0 && scope.boundary && !list.contains(scope.boundary)) return posts
    for (const el of elements.slice(Math.max(0, focus))) {
      if (el.matches(article)) {
        if ((el.closest(row) || el).parentElement !== list) continue
        const body = el.querySelector(tweet)
        if (body && !body.closest(excluded)) posts.add(body)
      } else if (!el.closest(article)) {
        scope.boundary = el
        break
      }
    }
    return posts
  }

  function readable(node, item) {
    return item.kind === 'post' && postId(node.closest(article)) === item.id && plain(node) === item.text
  }

  return {units, article, describe, contextFor, selection, discussion, discussionPosts, readable, preferOriginal, rememberChoice}
})()
