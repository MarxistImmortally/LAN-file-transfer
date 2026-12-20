// LAN 文件分发服务：把本机目录和指定文件通过局域网分享给手机、平板、其他电脑。
// 只用 Node 内置模块；支持目录列表、下载、断点续传、上传、删除、自动刷新。
import { createReadStream, createWriteStream, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, dirname, extname, join, normalize, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'

const port = Number(process.env.SHARE_PORT ?? 8791)
const root = process.env.SHARE_DIR ?? process.cwd()
const allowUpload = process.env.SHARE_UPLOAD !== '0'
const allowDelete = process.env.SHARE_DELETE !== '0'
// 启动脚本把本机局域网地址传进来（JSON 数组 [{"host":"ip:port","label":"..."}] 或旧的逗号分隔形式），
// 用于在页面里生成手机可用的链接，并标清哪条地址对应哪种手机连接方式。
const lanHosts = (() => {
  const raw = process.env.SHARE_HOSTS ?? ''
  if (raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) return parsed.map(entry => (typeof entry === 'string' ? { host: entry, label: '' } : entry))
    } catch { /* 解析失败时退回按逗号拆分 */ }
  }
  return raw.split(',').map(host => host.trim()).filter(Boolean).map(host => ({ host, label: '' }))
})()
// 额外共享的路径由启动脚本写入一个 UTF-8 文本文件，每行一个，避免命令行引号与中文路径的转义问题。
const extraRoots = (() => {
  const listFile = process.env.SHARE_EXTRAS
  if (!listFile) return []
  try {
    return readFileSync(listFile, 'utf8').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  } catch {
    return []
  }
})()

// 取消共享只影响内存里的列表，不动磁盘上的原文件。
const hiddenExtras = new Set()

mkdirSync(root, { recursive: true })

const TYPES = {
  '.zip': 'application/zip', '.7z': 'application/x-7z-compressed', '.rar': 'application/vnd.rar',
  '.apk': 'application/vnd.android.package-archive', '.exe': 'application/octet-stream',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.log': 'text/plain; charset=utf-8',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

/** 递归列出目录内的文件，最多 4 层，跳过隐藏文件。 */
function walk(dir, prefix = '', depth = 0) {
  if (depth > 3) return []
  const out = []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const abs = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walk(abs, `${prefix}${entry.name}/`, depth + 1))
    else if (entry.isFile()) {
      const stat = statSync(abs)
      out.push({ rel: prefix + entry.name, name: entry.name, size: stat.size, mtime: stat.mtimeMs })
    }
  }
  return out
}

function inboxFiles() {
  return walk(root).sort((a, b) => b.mtime - a.mtime)
}

/** 只允许操作分享目录内部的文件。 */
function resolveInbox(relPath) {
  const abs = normalize(join(root, relPath))
  if (abs !== root && !abs.startsWith(root.endsWith(sep) ? root : root + sep)) return undefined
  try {
    return statSync(abs).isFile() ? abs : undefined
  } catch {
    return undefined
  }
}

/** 展开额外共享的路径；每项的 id 就是它的绝对路径。 */
function extrasList() {
  const out = []
  for (const extraRoot of extraRoots) {
    try {
      const stat = statSync(extraRoot)
      if (stat.isFile()) {
        if (!hiddenExtras.has(extraRoot)) out.push({ id: extraRoot, name: basename(extraRoot), size: stat.size, mtime: stat.mtimeMs })
      } else if (stat.isDirectory()) {
        for (const item of walk(extraRoot)) {
          const abs = join(extraRoot, item.rel)
          if (hiddenExtras.has(abs)) continue
          out.push({ id: abs, name: item.rel, size: item.size, mtime: item.mtime })
        }
      }
    } catch {
      continue
    }
  }
  return out
}

function safeName(raw) {
  const cleaned = String(raw ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim()
  return cleaned.slice(0, 180) || `file-${Date.now()}`
}

function statExists(path) {
  try {
    statSync(path)
    return true
  } catch {
    return false
  }
}

function uniquePath(dir, name) {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  let candidate = join(dir, name)
  for (let i = 1; statExists(candidate); i += 1) candidate = join(dir, `${stem} (${i})${ext}`)
  return candidate
}

/** 删除文件后自下而上清理空目录，不动分享根目录。 */
function pruneEmptyParents(absPath) {
  let current = dirname(absPath)
  while (current !== root && current.startsWith(root)) {
    try {
      if (readdirSync(current).length > 0) return
      rmdirSync(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

function sendFile(req, res, absPath, downloadName) {
  let stat
  try {
    stat = statSync(absPath)
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('文件不存在')
    return
  }
  // 同时提供 ASCII 兜底文件名和 RFC 5987 UTF-8 文件名，兼容 Android/iOS 浏览器的下载器。
  const fallbackName = String(downloadName).replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'download'
  const headers = {
    'content-type': TYPES[extname(absPath).toLowerCase()] ?? 'application/octet-stream',
    'content-disposition': 'attachment; filename="' + fallbackName + '"; filename*=UTF-8' + String.fromCharCode(39, 39) + encodeURIComponent(downloadName),
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'last-modified': new Date(stat.mtimeMs).toUTCString(),
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '')
  if (range !== null && (range[1] !== '' || range[2] !== '')) {
    const start = range[1] === '' ? Math.max(0, stat.size - Number(range[2])) : Number(range[1])
    const end = range[1] === '' || range[2] === '' ? stat.size - 1 : Math.min(Number(range[2]), stat.size - 1)
    if (Number.isNaN(start) || start > end || start >= stat.size) {
      res.writeHead(416, { 'content-range': `bytes */${stat.size}` }).end()
      return
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${stat.size}`, 'content-length': end - start + 1 })
    if (req.method === 'HEAD') { res.end(); return }
    createReadStream(absPath, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, { ...headers, 'content-length': stat.size })
  if (req.method === 'HEAD') { res.end(); return }
  createReadStream(absPath).pipe(res)
}

function json(res, value) {
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

const PAGE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>局域网文件共享</title>
<style>
body{font:16px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;margin:0;padding:16px;background:#f6f7f9;color:#1c1e21}
h1{font-size:20px;margin:0 0 4px}.sub{color:#666;font-size:13px;margin-bottom:14px;word-break:break-all}
.card{background:#fff;border-radius:12px;padding:12px 16px;margin-bottom:14px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h2{font-size:15px;margin:0 0 8px;color:#333;display:flex;justify-content:space-between;align-items:center}
table{width:100%;border-collapse:collapse}td{padding:10px 0;border-top:1px solid #eee;vertical-align:middle}
td.s{color:#777;font-size:13px;white-space:nowrap;text-align:right;padding-left:8px}
td.a{white-space:nowrap;text-align:right;padding-left:8px}
a{color:#0a6cff;text-decoration:none;word-break:break-all}.phoneLink{display:inline-block;padding:2px 0}
button{border:1px solid #d5dbe5;background:#fff;color:#33415c;border-radius:8px;padding:5px 10px;font-size:13px;cursor:pointer;margin-left:6px}
button:hover{background:#f2f6ff}button.danger{color:#c0392b;border-color:#f0c4bf}
.empty{color:#999;font-size:14px;padding:8px 0}
#drop{border:2px dashed #c8d2e0;border-radius:10px;padding:16px;text-align:center;color:#5a6b85}
#bar{height:6px;background:#e6ecf5;border-radius:3px;margin-top:10px;overflow:hidden}#bar i{display:block;height:100%;width:0;background:#0a6cff;transition:width .2s}
.linkbox{background:#f4f7ff;border:1px solid #dfe7fb;border-radius:8px;padding:8px 10px;margin-top:8px;font-size:13px;word-break:break-all}
.linkbox b{color:#33415c}
small{color:#999}
</style></head><body>
<h1>局域网文件共享</h1>
<div class="sub">分享目录：<span id="root"></span>　端口：${port}<br>手机与电脑需在同一 Wi-Fi 下；列表每 3 秒自动刷新。</div>
<div class="card" id="phoneHint" style="display:none;background:#fff8e6;border:1px solid #f3e0b5"><b>这是电脑本机地址</b>，手机请连接同一个 Wi-Fi 后使用下面的局域网地址。<br><span id="phoneUrl" style="font-size:15px;word-break:break-all"></span> <button id="copyPhone">复制手机地址</button></div>
<div class="card"><h2>可下载文件（<span id="count">0</span>）<button onclick="refresh()">立即刷新</button></h2>
<div id="files"><div class="empty">加载中…</div></div></div>
<div class="card" id="extraCard" style="display:none"><h2>本次指定共享（<span id="extraCount">0</span>）</h2><div id="extras"></div></div>
<div class="card" id="uploadCard" style="display:none"><h2>上传到电脑</h2>
<div id="drop"><input id="picker" type="file" multiple><div id="status">选择文件后自动上传，存到分享目录。</div><div id="bar"><i></i></div></div>
<div id="links"></div></div>
<noscript><div class="card">需要启用 JavaScript 才能查看列表；可直接访问 <a href="/api/list">/api/list</a>。</div></noscript>
<script>
const $ = id => document.getElementById(id)
const canDelete = ${allowDelete ? 'true' : 'false'}
const LAN_HOSTS = ${JSON.stringify(lanHosts)}
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'].includes(location.hostname)
// 本机（127.0.0.1）打开页面时，复制/上传生成的链接要换成局域网地址，否则手机打不开。
const SHARE_ORIGIN = LOOPBACK && LAN_HOSTS.length ? 'http://' + LAN_HOSTS[0].host : location.origin
let uploading = false

function fmtSize(n){if(n<1024)return n+' B';if(n<1048576)return (n/1024).toFixed(1)+' KB';if(n<1073741824)return (n/1048576).toFixed(1)+' MB';return (n/1073741824).toFixed(2)+' GB'}
function fmtTime(ms){const d=new Date(ms),p=n=>String(n).padStart(2,'0');return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes())}
function esc(t){return String(t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function urlOf(item){return SHARE_ORIGIN + (item.kind === 'x' ? '/download?x=' + encodeURIComponent(item.id) : '/download?p=' + encodeURIComponent(item.rel))}
function hostOrigin(entry){
  const host = typeof entry === 'string' ? entry : entry && entry.host
  return host ? 'http://' + host : ''
}

async function copyLink(url, btn){
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(url) }
    else { const ta=document.createElement('textarea'); ta.value=url; ta.style.position='fixed'; ta.style.opacity='0'; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta) }
    const old=btn.textContent; btn.textContent='已复制'; setTimeout(()=>{btn.textContent=old},1200)
  } catch { window.prompt('复制下面的链接：', url) }
}

function row(item){
  const tb = document.createElement('tr')
  const size = fmtSize(item.size), time = fmtTime(item.mtime)
  tb.innerHTML = '<td><a class="downloadLink" href="'+esc(urlOf(item))+'" download="">'+esc(item.name)+'</a></td><td class="s">'+size+'<br>'+time+'</td><td class="a"></td>'
  const cell = tb.querySelector('td.a')
  const b1 = document.createElement('button'); b1.textContent='复制链接'
  b1.onclick = () => copyLink(urlOf(item), b1); cell.appendChild(b1)
  if (canDelete) {
    const b2 = document.createElement('button'); b2.className='danger'; b2.textContent = item.kind === 'x' ? '取消共享' : '删除'
    b2.onclick = async () => {
      const tip = item.kind === 'x' ? '从共享列表移除「'+item.name+'」？不会删除磁盘上的原文件。' : '删除「'+item.name+'」？文件会从电脑上真正删除。'
      if (!confirm(tip)) return
      b2.disabled = true
      const target = item.kind === 'x' ? '/unshare?x=' + encodeURIComponent(item.id) : '/delete?p=' + encodeURIComponent(item.rel)
      const res = await fetch(target, { method: 'POST' })
      if (!res.ok) { alert('操作失败：' + (await res.text())); b2.disabled = false; return }
      refresh()
    }
    cell.appendChild(b2)
  }
  return tb
}

async function refresh(){
  try {
    const data = await (await fetch('/api/list', { cache: 'no-store' })).json()
    $('root').textContent = data.root
    $('uploadCard').style.display = data.upload ? '' : 'none'
    $('count').textContent = data.files.length
    const box = $('files'); box.innerHTML = ''
    if (data.files.length === 0) { box.innerHTML = '<div class="empty">分享目录里还没有文件；让别人上传，或把文件放进分享目录。</div>' }
    else { const t = document.createElement('table'); for (const f of data.files) t.appendChild(row({ ...f, kind: 'i' })); box.appendChild(t) }
    $('extraCount').textContent = data.extras.length
    $('extraCard').style.display = data.extras.length ? '' : 'none'
    const ebox = $('extras'); ebox.innerHTML = ''
    if (data.extras.length) { const t2 = document.createElement('table'); for (const x of data.extras) t2.appendChild(row({ ...x, kind: 'x' })); ebox.appendChild(t2) }
  } catch { /* 网络抖动时保持上一次列表 */ }
}

setInterval(() => { if (!document.hidden && !uploading) refresh() }, 3000)
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })

const picker = $('picker')
if (picker) picker.addEventListener('change', async () => {
  const files = [...picker.files]; if (!files.length) return
  uploading = true
  for (let i = 0; i < files.length; i++) {
    const f = files[i]
    $('status').textContent = '正在上传 ' + (i + 1) + '/' + files.length + '：' + f.name
    $('bar').firstElementChild.style.width = '0%'
    try {
      const xhr = new XMLHttpRequest()
      xhr.open('POST', '/upload?name=' + encodeURIComponent(f.name))
      xhr.upload.onprogress = e => { if (e.lengthComputable) $('bar').firstElementChild.style.width = (e.loaded / e.total * 100) + '%' }
      const result = await new Promise((resolve, reject) => {
        xhr.onload = () => xhr.status < 300 ? resolve(JSON.parse(xhr.responseText)) : reject(new Error('HTTP ' + xhr.status + ' ' + String(xhr.responseText || '').slice(0, 160)))
        xhr.onerror = () => reject(new Error('网络错误'))
        xhr.send(f)
      })
      addLink(result)
      $('status').textContent = '已上传 ' + (i + 1) + '/' + files.length
    } catch (err) { $('status').textContent = '上传失败：' + f.name + '（' + err.message + '）'; uploading = false; refresh(); return }
  }
  uploading = false; picker.value = ''
  $('status').textContent = '上传完成，链接已生成。'
  refresh()
})

function addLink(result){
  const url = SHARE_ORIGIN + '/download?p=' + encodeURIComponent(result.rel)
  const box = document.createElement('div'); box.className = 'linkbox'
  box.innerHTML = '<b>' + esc(result.name) + '</b> 的下载链接：<br><span>' + esc(url) + '</span> '
  const b = document.createElement('button'); b.textContent = '复制链接'; b.onclick = () => copyLink(url, b)
  box.appendChild(b)
  $('links').prepend(box)
}

if (LOOPBACK) {
  const hint = $('phoneHint')
  const phone = LAN_HOSTS.length ? hostOrigin(LAN_HOSTS[0]) + '/' : ''
  hint.style.display = ''
  $('phoneUrl').innerHTML = LAN_HOSTS.length
    ? LAN_HOSTS.map(h => {
        const origin = hostOrigin(h)
        return '<div><a class="phoneLink" href="' + esc(origin + '/') + '">' + esc(origin + '/') + '</a> <span style="color:#666">' + esc(h.label || '') + '</span></div>'
      }).join('')
    : '（未找到局域网地址，请确认电脑已连接 Wi-Fi）'
  $('copyPhone').onclick = () => copyLink(phone || location.href, $('copyPhone'))
}

refresh()
</script>
</body></html>`

const server = createServer(async (req, res) => {
  const startedAt = Date.now()
  const url = new URL(req.url ?? '/', 'http://localhost')
  const query = url.searchParams
  const remote = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '')
  // 访问日志：手机连不上时，看窗口里有没有来自手机 IP 的请求，是区分“网络不通”和“链接本身有问题”的关键依据。
  res.on('finish', () => {
    const when = new Date().toLocaleTimeString('zh-CN', { hour12: false })
    console.log(`[${when}] ${remote} ${req.method} ${decodeURIComponent(url.pathname)} -> ${res.statusCode} ${Date.now() - startedAt}ms`)
  })
  try {
    if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
      })
      if (req.method === 'HEAD') { res.end(); return }
      res.end(PAGE)
      return
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (url.pathname === '/download') {
        const extraPath = query.get('x')
        if (extraPath !== null) {
          const item = extrasList().find(entry => entry.id === extraPath)
          if (item === undefined) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('文件不存在'); return }
          sendFile(req, res, item.id, item.name)
          return
        }
        const absPath = resolveInbox(query.get('p') ?? '')
        if (absPath === undefined) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('文件不存在'); return }
        sendFile(req, res, absPath, basename(absPath))
        return
      }
      if (url.pathname === '/api/list') {
        json(res, {
          root, upload: allowUpload, delete: allowDelete, hosts: lanHosts,
          files: inboxFiles().map(file => ({ ...file, url: '/download?p=' + encodeURIComponent(file.rel) })),
          extras: extrasList().map(item => ({ ...item, url: '/download?x=' + encodeURIComponent(item.id) })),
        })
        return
      }
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ok from ' + remote)
        return
      }
    }
    if (req.method === 'POST' && url.pathname === '/upload') {
      if (!allowUpload) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('上传已关闭'); return }
      const target = uniquePath(root, safeName(query.get('name')))
      const temp = `${target}.part`
      try {
        await pipeline(req, createWriteStream(temp))
        renameSync(temp, target)
      } catch (error) {
        try { unlinkSync(temp) } catch { /* 临时文件可能尚未创建 */ }
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ ok: false, error: String(error) }))
        return
      }
      json(res, { ok: true, name: basename(target), rel: basename(target), size: statSync(target).size })
      return
    }
    if (req.method === 'POST' && url.pathname === '/delete') {
      if (!allowDelete) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('删除已关闭'); return }
      const absPath = resolveInbox(query.get('p') ?? '')
      if (absPath === undefined) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('文件不存在'); return }
      try {
        unlinkSync(absPath)
        pruneEmptyParents(absPath)
      } catch (error) {
        res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(`删除失败：${String(error)}`)
        return
      }
      json(res, { ok: true })
      return
    }
    if (req.method === 'POST' && url.pathname === '/unshare') {
      const extraPath = query.get('x') ?? ''
      if (!extrasList().some(entry => entry.id === extraPath)) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('该项目不在共享列表中'); return }
      hiddenExtras.add(extraPath)
      json(res, { ok: true })
      return
    }
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' }).end('不支持的方法或路径')
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }).end(`服务异常：${String(error)}`)
  }
})

server.on('connection', socket => {
  const remote = (socket.remoteAddress ?? '').replace(/^::ffff:/, '')
  if (!remote.startsWith('127.') && remote !== '::1') console.log(`[conn] ${remote} 已连上`)
})

server.listen(port, '0.0.0.0', () => {
  console.log(`[lan-share] http://127.0.0.1:${port}/  dir=${root} upload=${allowUpload} extras=${extraRoots.length}`)
})

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => { server.close(); process.exit(0) })
