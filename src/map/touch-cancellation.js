// Keep normal OpenLayers gestures live. A system gesture can take ownership
// after the map has already processed some pointer moves.
export function handleCancelledTouches(map) {
 const fingers = new Map()
 let gesture

 map.on('pointerdown', ({originalEvent: event}) => {
  if (event.pointerType !== 'touch') return
  if (!fingers.size) {
   const view = map.getView()
   gesture = {
    view, center: view.getCenter()?.slice(), resolution: view.getResolution(),
    rotation: view.getRotation(), moved: false, cancelled: false,
   }
  }
  fingers.set(event.pointerId, event.target)
 })

 map.on('pointerdrag', ({originalEvent: event}) => {
  if (!fingers.has(event.pointerId)) return
  if (gesture.cancelled) return false
  gesture.moved = true
 })

 map.on('pointerup', event => {
  const pointer = event.originalEvent
  if (!fingers.delete(pointer.pointerId)) return

  if (pointer.type === 'pointercancel') gesture.cancelled = true
  if (gesture.cancelled) {
   // OL dispatches pointercancel as pointerup. Let its interactions release
   // their pointers, but suppress the click OL might otherwise synthesize.
   event.preventDefault()
   if (gesture.moved) {
    const {view, center, resolution, rotation} = gesture
    queueMicrotask(() => {
     if (map.getView() !== view) return
     view.cancelAnimations()
     view.setRotation(rotation)
     view.setResolution(resolution)
     view.setCenter(center)
    })
   }
  }
  if (!fingers.size) gesture = undefined
 })

 const document = map.getOwnerDocument()
 document.addEventListener('visibilitychange', () => {
  if (!document.hidden) return
  // Some app switches hide the page before it receives a pointercancel.
  // Send the cancellation through the usual release path to reset OL too.
  for (const [pointerId, target] of fingers) {
   const viewport = map.getViewport()
   const recipient = viewport.contains(target) ? target : viewport
   recipient.dispatchEvent(new PointerEvent('pointercancel', {
    pointerId, pointerType: 'touch', bubbles: true, cancelable: true,
   }))
  }
 })
}
