import {planExtract, writeExtract} from './pmtiles-extract.mjs'

const get = id => document.getElementById(id)
const zoom = get('zoom'), check = get('plan'), download = get('download'), cancel = get('cancel')
const progress = get('progress'), status = get('status')
const sizeText = bytes => `${(bytes / 1024 ** 2).toFixed(1)} MiB`
let plan, active

function busy(value) {
 zoom.disabled = value
 check.disabled = value
 download.disabled = value || !plan
 cancel.hidden = !value
}

zoom.addEventListener('change', () => {
 plan = undefined
 download.disabled = true
 progress.hidden = true
 status.textContent = 'Check the size before starting the download.'
})

cancel.addEventListener('click', () => active?.abort())
check.addEventListener('click', async () => {
 active = new AbortController()
 plan = undefined
 busy(true)
 progress.hidden = true
 status.textContent = 'Reading the Mapterhorn index…'
 try {
  plan = await planExtract({zoom: Number(zoom.value), signal: active.signal,
   onProgress: n => { status.textContent = `Reading the Mapterhorn index… ${n} sections checked.` }})
  status.textContent = `${plan.count.toLocaleString()} tiles · ${sizeText(plan.size)}.`
  if (plan.missing) status.textContent += ` ${plan.missing} requested tiles are missing from the source.`
 } catch (error) {
  status.textContent = active.signal.aborted ? 'Size check canceled.' : `Size check failed. ${error.message}`
 } finally {
  active = undefined
  busy(false)
 }
})

async function diskBuffer() {
 if (!navigator.storage?.getDirectory || !('Worker' in window)) return null
 const worker = new Worker(new URL('./save-worker.mjs', import.meta.url), {type: 'module'})
 const pending = new Map()
 let sequence = 0
 const invoke = (action, value) => new Promise((resolve, reject) => {
  const id = ++sequence
  pending.set(id, {resolve, reject})
  worker.postMessage({id, action, value}, value ? [value] : [])
 })
 worker.onmessage = ({data: {id, result, error}}) => {
  const request = pending.get(id)
  pending.delete(id)
  if (error) request.reject(Error(error))
  else request.resolve(result)
 }
 worker.onerror = () => {
  for (const request of pending.values()) request.reject(Error('On-device file storage is unavailable.'))
  pending.clear()
 }
 try {
  await invoke('open')
  return {
   write: chunk => invoke('write', chunk.slice().buffer),
   finish: () => invoke('finish'),
   remove: async () => {
    try { await invoke('delete') } finally { worker.terminate() }
   },
  }
 } catch {
  worker.terminate()
  return null
 }
}

download.addEventListener('click', async () => {
 if (!plan) return
 active = new AbortController()
 busy(true)
 const current = plan
 const name = `tafjordfjella-z${current.zoom}.pmtiles`
 const chunks = []
 let file, disk
 try {
  if ('showSaveFilePicker' in window) {
   const handle = await window.showSaveFilePicker({suggestedName: name})
   file = await handle.createWritable()
  } else {
   disk = await diskBuffer()
   if (!disk && current.size > 500 * 1024 ** 2 && !window.confirm(
    'This browser could not open disk-backed storage. Downloading the full extract may use substantial memory. Continue?',
   )) {
    status.textContent = 'Download canceled. Zoom 14 is smaller.'
    return
   }
  }
  progress.hidden = false
  progress.max = current.size
  progress.value = 0
  status.textContent = 'Downloading terrain… Keep this page open.'
  const completed = done => {
   progress.value = done
   status.textContent = `Downloading terrain… ${sizeText(done)} of ${sizeText(current.size)}. Keep this page open.`
  }
  await writeExtract(current, chunk => file ? file.write(chunk) : disk ? disk.write(chunk) : chunks.push(chunk), {signal: active.signal, progress: completed})
  if (file) {
   await file.close()
   status.textContent = `Saved ${name}.`
  } else {
   const link = document.createElement('a')
   link.href = URL.createObjectURL(disk ? await disk.finish() : new Blob(chunks, {type: 'application/octet-stream'}))
   link.download = name
   link.textContent = 'Save PMTiles file'
   status.textContent = 'Download ready. '
   status.append(link)
   link.click()
   setTimeout(() => {
    URL.revokeObjectURL(link.href)
    disk?.remove().catch(() => {})
   }, 30 * 60 * 1000)
  }
 } catch (error) {
  await file?.abort().catch(() => {})
  await disk?.remove().catch(() => {})
  status.textContent = active.signal.aborted || error.name === 'AbortError' ? 'Download canceled.' : `Download failed. ${error.message}`
 } finally {
  active = undefined
  busy(false)
 }
})
