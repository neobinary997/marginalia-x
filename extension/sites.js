const origins = ['https://*/*', 'http://*/*']
const files = ['web.js', 'ui.js', 'content.js']
const id = 'web-selection'

export function siteOf(address) {
  if (address && /^https?:\/\//i.test(address)) {
    const {hostname, protocol, pathname} = new URL(address)
    if (protocol === 'https:' && /^(www\.)?(x|twitter)\.com$/.test(hostname)) {
      return {kind:'x'}
    }
    if (hostname !== 'chromewebstore.google.com' &&
        !(hostname === 'chrome.google.com' && pathname.startsWith('/webstore'))) {
      return {kind:'web'}
    }
  }
  return {kind:'unsupported'}
}

export async function allowed() {
  const {webSites} = await chrome.storage.local.get('webSites')
  return webSites?.enabled === true && await chrome.permissions.contains({origins})
}

async function register(enabled) {
  const [existing] = await chrome.scripting.getRegisteredContentScripts({ids:[id]})
  if (!enabled) {
    if (existing) await chrome.scripting.unregisterContentScripts({ids:[id]})
    return
  }
  const excludeMatches = [
    ...chrome.runtime.getManifest().content_scripts[0].matches,
    'https://chromewebstore.google.com/*', 'https://chrome.google.com/webstore*'
  ]
  const script = {id, matches:origins, excludeMatches, js:files, runAt:'document_idle'}
  if (existing) await chrome.scripting.updateContentScripts([script])
  else await chrome.scripting.registerContentScripts([script])
}

// Chrome's dynamic registration covers future navigations. Also apply a
// toggle to existing documents, including other windows on the same site.
async function applyToTabs(enabled) {
  const tabs = await chrome.tabs.query({})
  // Issue commands in order but never queue a settings change behind a frozen
  // tab. A late injection must still pass the background's activation check.
  for (const tab of tabs) {
    if (tab.id == null || tab.discarded) continue
    if (!enabled) {
      chrome.tabs.sendMessage(tab.id, {type:'disableWeb'}).catch(() => {})
    } else if (siteOf(tab.url).kind === 'web') {
      chrome.scripting.executeScript({target:{tabId:tab.id}, files}).catch(() => {})
    }
  }
}

async function update(change) {
  const current = await allowed()
  let enabled = current
  if (change?.type === 'setSites') {
    if (typeof change.enabled !== 'boolean') throw new Error('无效的网页划词设置。')
    if (change.enabled && !await chrome.permissions.contains({origins})) {
      throw new Error('请先允许访问 HTTP 和 HTTPS 网站。')
    }
    enabled = change.enabled
  }
  await register(enabled)
  try {
    await chrome.storage.local.set({webSites:{enabled}})
  } catch (error) {
    await register(current)
    throw error
  }
  await applyToTabs(enabled)
  return {enabled}
}

// Serialize changes from different windows, updates and permission revocation.
let pending = Promise.resolve()
export function syncSites(change) {
  const result = pending.then(() => update(change))
  pending = result.catch(() => {})
  return result
}

export async function siteSettings(message) {
  return message.type === 'setSites' ? syncSites(message) : {enabled: await allowed()}
}
