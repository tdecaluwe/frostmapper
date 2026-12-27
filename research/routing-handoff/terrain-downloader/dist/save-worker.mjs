let parent, entry, handle, name, offset = 0

self.onmessage = async ({data: {id, action, value}}) => {
 try {
  let result
  if (action === 'open') {
   parent = await navigator.storage.getDirectory()
   name = `download-${crypto.randomUUID()}.pmtiles`
   entry = await parent.getFileHandle(name, {create: true})
   handle = await entry.createSyncAccessHandle()
  } else if (action === 'write') {
   const bytes = new Uint8Array(value)
   const written = handle.write(bytes, {at: offset})
   if (written !== bytes.length) throw Error('The phone could not finish writing the terrain file.')
   offset += written
  } else if (action === 'finish') {
   handle.flush()
   handle.close()
   handle = null
   result = await entry.getFile()
  } else if (action === 'delete') {
   handle?.close()
   handle = null
   if (name) await parent.removeEntry(name)
  }
  self.postMessage({id, result})
 } catch (err) {
  if (action === 'open' && name) await parent?.removeEntry(name).catch(() => {})
  self.postMessage({id, error: err.message})
 }
}
