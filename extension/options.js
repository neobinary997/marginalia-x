import { endpoint, permissionFor } from './api.js'

const form = document.querySelector('#settings')
const fields = document.querySelector('#fields')
const address = document.querySelector('#baseUrl')
const model = document.querySelector('#model')
const key = document.querySelector('#apiKey')
const status = document.querySelector('#status')
const clear = document.querySelector('#clear')
const dialog = document.querySelector('#confirmClear')
const cacheStatus = document.querySelector('#cacheStatus')
const state = document.querySelector('#state')
const count = document.querySelector('#count')
const reveal = document.querySelector('#reveal')
const help = document.querySelector('#help')
const hint = document.querySelector('#addressHint')
const appearance = document.querySelector('#appearance')
const appearanceStatus = document.querySelector('#appearanceStatus')
const sites = document.querySelector('#sites')
const webToggle = document.querySelector('#webToggle')
const sitesStatus = document.querySelector('#sitesStatus')
const systemDark = document.defaultView.matchMedia?.('(prefers-color-scheme: dark)')
let selectedAppearance = 'auto'
let keyOrigin
let webEnabled

async function updateSites(enabled) {
  sites.disabled = true
  show(sitesStatus, '')
  try {
    if (enabled) {
      const granted = await chrome.permissions.request({origins: ['https://*/*', 'http://*/*']})
      if (!granted) throw new Error('未授权网站访问，网页划词保持关闭。')
    }
    const result = await chrome.runtime.sendMessage(enabled === undefined ? {type: 'sites'} : {type: 'setSites', enabled})
    if (!result?.ok) throw new Error(result?.error || '无法读取网页划词设置。')
    webEnabled = result.enabled
    webToggle.setAttribute('aria-checked', String(webEnabled))
    webToggle.title = webEnabled ? '已开启，点击关闭' : '已关闭，点击开启'
  } catch (error) {
    show(sitesStatus, error.message || '网页划词设置失败，请重试。', 'error')
  } finally {
    sites.disabled = webEnabled === undefined
  }
}

webToggle.addEventListener('click', () => updateSites(!webEnabled))

help.addEventListener('click', () => {
  hint.hidden = !hint.hidden
  help.setAttribute('aria-expanded', String(!hint.hidden))
})

function updateTheme() {
  const dark = selectedAppearance === 'auto' ? systemDark?.matches : selectedAppearance === 'dark'
  document.documentElement.dataset.appearance = dark ? 'dark' : 'light'
}

systemDark?.addEventListener('change', updateTheme)
updateTheme()

function applyAppearance(value) {
  selectedAppearance = value === 'light' || value === 'dark' ? value : 'auto'
  updateTheme()
  for (const button of appearance.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.appearance === selectedAppearance))
  }
}

async function loadAppearance() {
  try {
    const settings = await chrome.storage.local.get('appearance')
    applyAppearance(settings.appearance)
    appearance.disabled = false
  } catch {
    show(appearanceStatus, '无法读取外观设置，请重新打开设置弹窗。', 'error')
  }
}

appearance.addEventListener('click', async event => {
  const value = event.target.dataset.appearance
  const previous = selectedAppearance
  if (!value || value === previous || appearance.disabled) return
  appearance.disabled = true
  show(appearanceStatus, '')
  applyAppearance(value)
  try {
    await chrome.storage.local.set({ appearance: value })
  } catch {
    applyAppearance(previous)
    show(appearanceStatus, '外观设置保存失败，请重试。', 'error')
  } finally {
    appearance.disabled = false
  }
})

function maskKey(hidden = true) {
  key.type = hidden ? 'password' : 'text'
  reveal.setAttribute('aria-pressed', String(!hidden))
  reveal.setAttribute('aria-label', hidden ? '显示密钥' : '隐藏密钥')
}

reveal.addEventListener('click', () => maskKey(key.type === 'text'))

function showCount(total) {
  count.textContent = total.toLocaleString('zh-CN') + ' 条译文与解读'
  clear.disabled = total === 0
}

async function loadCount() {
  clear.disabled = true
  try {
    const result = await chrome.runtime.sendMessage({type: 'count'})
    if (!Number.isInteger(result?.count)) throw new Error()
    showCount(result.count)
  } catch {
    show(cacheStatus, '暂时无法读取缓存数量。', 'error')
    clear.disabled = false
  }
}

function show(element, message, state = '') {
  element.textContent = message
  element.dataset.state = state
}

function origin() {
  try {
    return endpoint(address.value.trim()).origin
  } catch {
    return null
  }
}

async function load() {
  try {
    const { config } = await chrome.storage.local.get('config')
    address.value = config?.baseUrl ?? ''
    model.value = config?.model ?? ''
    key.value = config?.apiKey ?? ''
    keyOrigin = origin()
    if (config?.model && config.baseUrl) show(state, '已保存', 'success')
    else show(state, '待配置')
    fields.disabled = false
  } catch {
    show(state, '读取失败', 'error')
    show(status, '无法读取设置，请重新打开设置弹窗。', 'error')
  }
}

form.addEventListener('input', event => {
  show(state, '未保存')
  show(status, '')
  if (event.target === key) keyOrigin = origin()
  if (event.target !== address || !key.value) return
  const nextOrigin = origin()
  if (nextOrigin && nextOrigin !== keyOrigin) {
    key.value = ''
    maskKey()
    keyOrigin = null
    show(status, '服务地址已更换，已清空旧密钥。请填写新服务的密钥。')
  }
})

form.addEventListener('submit', async event => {
  event.preventDefault()
  const test = event.submitter?.id === 'test'
  const config = { baseUrl: address.value.trim(), model: model.value.trim(), apiKey: key.value.trim() }
  fields.disabled = true
  maskKey()
  try {
    const url = endpoint(config.baseUrl)
    if (!config.model) throw new Error('请填写模型名称。')
    if (config.apiKey && url.origin !== keyOrigin) {
      key.value = ''
      throw new Error('请为当前服务重新填写密钥。')
    }
    show(status, '正在申请服务访问权限…')
    const granted = await chrome.permissions.request({ origins: [permissionFor(config.baseUrl)] })
    if (!granted) throw new Error('请允许访问该服务地址后再试。')
    if (test) {
      show(status, '正在测试连接…')
      const result = await chrome.runtime.sendMessage({ type: 'test', config })
      if (!result?.ok) throw new Error(result?.error || '连接测试失败，请检查服务设置。')
      show(status, '连接成功。点击「保存设置」应用当前配置。', 'success')
    } else {
      await chrome.storage.local.set({ config })
      show(state, '已保存', 'success')
      show(status, '设置已保存。', 'success')
    }
  } catch (error) {
    show(status, error.message || '操作失败，请重试。', 'error')
  } finally {
    fields.disabled = false
  }
})

clear.addEventListener('click', () => {
  dialog.returnValue = ''
  dialog.showModal()
})

dialog.addEventListener('close', async () => {
  if (dialog.returnValue !== 'clear') return
  clear.disabled = true
  show(cacheStatus, '正在清空缓存…')
  try {
    const result = await chrome.runtime.sendMessage({ type: 'clear' })
    if (!result?.ok) throw new Error(result?.error || '清空失败，请重试。')
    showCount(0)
    show(cacheStatus, '已清空所有本地译文和解读。', 'success')
  } catch (error) {
    clear.disabled = false
    show(cacheStatus, error.message || '清空失败，请重试。', 'error')
  }
})

load()
loadAppearance()
loadCount()
updateSites()
