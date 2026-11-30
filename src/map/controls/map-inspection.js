const inspectors = new WeakMap()

export function registerMapInspection(map, {root, inspect, close}) {
 let shared = inspectors.get(map)
 if (!shared) {
  shared = new MapInspection(map)
  inspectors.set(map, shared)
 }
 shared.add({root, inspect, close})
}

class MapInspection {
 constructor(map) {
  this.entries = []
  this.root = document.createElement('section')
  this.root.className = 'map-inspection'
  this.root.hidden = true
  this.root.setAttribute('aria-label','Map details')
  const header = document.createElement('header')
  const title = document.createElement('h2')
  title.textContent = 'Map details'
  const close = document.createElement('button')
  close.type = 'button'
  close.textContent = '×'
  close.setAttribute('aria-label','Close map details')
  close.addEventListener('click',()=>this.close())
  header.append(title,close)
  this.content = document.createElement('div')
  this.content.className = 'map-inspection-content'
  this.root.append(header,this.content)
  document.body.append(this.root)
  this.observer = new MutationObserver(()=>this.update())
  map.on('singleclick',event=>{
   for (const entry of this.entries) {
    try {
     if (!entry.inspect(event) && !entry.root.hidden) entry.close()
    } catch (error) {
     console.error('Map details unavailable',error)
     if (!entry.root.hidden) entry.close()
    }
   }
   this.update()
  })
  document.addEventListener('keydown',event=>{
   if (event.key === 'Escape' && !this.root.hidden) this.close()
  })
 }

 add(entry) {
  this.entries.push(entry)
  this.content.append(entry.root)
  this.observer.observe(entry.root,{attributes:true,attributeFilter:['hidden']})
  this.update()
 }

 update() {
  const opening = this.root.hidden
  this.root.hidden = this.entries.every(({root})=>root.hidden)
  if (opening && !this.root.hidden) this.content.scrollTop = 0
 }

 close() {
  for (const entry of this.entries) if (!entry.root.hidden) entry.close()
  this.update()
 }
}
