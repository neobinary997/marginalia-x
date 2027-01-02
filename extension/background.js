import { permissionFor, generateText } from './api.js'
import { cache, createService } from './cache.js'
import { allowed, siteOf, siteSettings, syncSites } from './sites.js'

const locked = chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'})

chrome.runtime.onInstalled.addListener(() => syncSites())
chrome.permissions.onRemoved.addListener(({origins}) => {
  if (origins?.length) return syncSites()
})

const appearanceOf = value => value === 'light' || value === 'dark' ? value : 'auto'

async function notifyTabs(message) {
  const tabs = await chrome.tabs.query({})
  await Promise.allSettled(tabs.filter(tab => tab.id != null).map(tab =>
    chrome.tabs.sendMessage(tab.id, message)))
}

// Never forward the config (including the API key) to content scripts.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.appearance) {
    notifyTabs({type: 'appearance', appearance: appearanceOf(changes.appearance.newValue)})
  }
})

async function callModel(config, item) {
  if (!config?.model || !config.baseUrl) throw new Error('请先设置 API 地址和模型名称。')
  const origins = [permissionFor(config.baseUrl)]
  if (!await chrome.permissions.contains({origins})) throw new Error('服务访问权限已失效，请重新保存设置。')
  return generateText(config, item)
}

const service = createService(async item => {
  const {config} = await chrome.storage.local.get('config')
  return callModel(config, item)
})

async function handle(message, sender) {
  await locked
  if (sender.id !== chrome.runtime.id) throw new Error('未知请求来源。')
  if (sender.url === chrome.runtime.getURL('options.html')) {
    if (message.type === 'sites' || message.type === 'setSites') return siteSettings(message)
    if (message.type === 'count') return {count: await cache.count()}
    if (message.type === 'test') {
      await callModel(message.config, {text: 'Hello, world!'})
      return {}
    }
    if (message.type === 'clear') {
      await service.clear()
      await notifyTabs({type: 'cleared'})
      return {}
    }
  }
  const site = siteOf(sender.url)
  const web = site.kind === 'web'
  if (site.kind === 'unsupported' || (web && (sender.frameId !== 0 || !await allowed()))) {
    throw new Error('此页面未启用网页划词。')
  }
  if (message.type === 'appearance') {
    const {appearance} = await chrome.storage.local.get('appearance')
    return {appearance: appearanceOf(appearance)}
  }
  if (message.type === 'settings') {
    try {
      await chrome.action.openPopup({windowId: sender.tab?.windowId})
    } catch {
      throw new Error('请点击浏览器工具栏或扩展菜单中的「旁译」打开设置。')
    }
    return {}
  }
  const {kind, id, text, context} = message.item ?? {}
  if (web) {
    if (kind !== 'selection' || typeof text !== 'string' || !text.trim() ||
        !['translate', 'explain'].includes(message.type)) throw new Error('仅支持网页划词。')
    // Derive identity from Chrome, never from a page. Only the selected text
    // and bounded paragraph context reach the model, never the page URL.
    const url = new URL(sender.url)
    const nearby = {}
    if (typeof context?.before === 'string') nearby.before = context.before.slice(-450)
    if (typeof context?.after === 'string') nearby.after = context.after.slice(0, 450)
    const item = {kind, id:'web:' + url.origin + url.pathname, text, context:nearby}
    if (message.type === 'explain') item.task = 'explain'
    return service.request(item, message.force)
  }
  if (!text?.trim() || !id) throw new Error('未找到可处理的文字。')
  const item = {kind, id, text, context}
  if (message.type === 'read') return {value: await service.read(item)}
  if (message.type === 'translate') return service.request(item, message.force)
  if (message.type === 'explain') return service.request({...item, task: 'explain'}, message.force)
  throw new Error('未知操作。')
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  handle(message, sender).then(
    result => reply({ok: true, ...result}),
    error => reply({ok: false, error: error.message || '操作失败，请重试。'})
  )
  return true
})
