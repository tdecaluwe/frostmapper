import {SLOPE_HALO} from '../terrain/slope.js?v=route-normal-rolling64default-v1'

export const MAX_TERRAIN_ZOOM = 15
export const MAX_CORRIDOR_TILES = 64
export const METERS_PER_PIXEL = 156543.03392804097
export const ROUTING_BLOCK = 32
export const MAX_PREFIX_ROWS = 448
export const STREAM_COARSE = true
const TILE = 256
const BLOCKS = TILE / ROUTING_BLOCK
const HALO = SLOPE_HALO

// The page warmup uses the same tile footprint as a worker terrain pass.
export function terrainGrid(corridor, zoom, includeSamples = true) {
 const {nodes, spacing} = corridor
 const latitude = (nodes[corridor.start][1] + nodes[corridor.end][1]) / 2 * Math.PI / 180
 // Aim for DEM samples at least as close as the graph nodes. Reduce source
 // zoom for long corridors that would exceed the tile request budget.
 let z = zoom ?? Math.min(MAX_TERRAIN_ZOOM, Math.max(0, Math.ceil(Math.log2(METERS_PER_PIXEL * Math.cos(latitude) / spacing))))
 let size = 256 * 2 ** z
 const tiles = new Map()
 const locate = ([lon, lat], collect = false) => {
  if (Math.abs(lat) > 85.05112878) return null
  const x = ((lon + 180) / 360) * size - 0.5
  const y = Math.max(0, Math.min(size - 1, (1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * size / 2 - 0.5))
  const left = Math.floor(x), top = Math.floor(y)
  const pixels = [[left, top], [left + 1, top], [left, top + 1], [left + 1, top + 1]].map(([px, py]) => {
   px = (px + size) % size
   py = Math.min(size - 1, py)
   const tx = Math.floor(px / 256), ty = Math.floor(py / 256), key = tx + '/' + ty
   if (collect && !tiles.has(key)) tiles.set(key, {tx, ty})
   return [tiles.get(key), (py % 256) * 256 + px % 256]
  })
  if (!includeSamples && collect) return null
  return {pixels, left, top, fx: x - left, fy: y - top, metersPerPixel: METERS_PER_PIXEL * Math.cos(lat * Math.PI / 180) / 2 ** z}
 }
 const collect = () => {
  if (includeSamples) return nodes.map(node => locate(node, true))
  for (const node of nodes) locate(node, true)
  return null
 }
 let samples = collect()
 while (tiles.size > MAX_CORRIDOR_TILES && z > 0) {
  z--
  size /= 2
  tiles.clear()
  samples = collect()
 }
 return {z, size, tiles, locate, samples}
}

// Cover all fine blocks and their full raw halo. The native elevation
// resampler also reads the succeeding row even for a zero fractional weight.
export function planNativeRows(z,requests,coarse){
 const tilesWide=2**(z-1),size=512*tilesWide
 const rowsFor=new Map()
 const blockSize=coarse?TILE:ROUTING_BLOCK
 for(const {tx,ty,blocks} of requests)for(const block of (coarse?[0]:blocks)){
  const left=tx*TILE+(block%BLOCKS)*ROUTING_BLOCK-HALO
  const top=ty*TILE+Math.floor(block/BLOCKS)*ROUTING_BLOCK-HALO
  const right=left+blockSize+2*HALO
  const first=Math.max(0,top)
  const bottom=Math.min(size,top+blockSize+2*HALO)
  for(let x=Math.floor(left/512);x<Math.ceil(right/512);x++)for(let y=Math.floor(first/512);y<Math.ceil(bottom/512);y++){
   const key=(z-1)+'/'+((x+tilesWide)%tilesWide)+'/'+y
   rowsFor.set(key,Math.max(rowsFor.get(key)??0,Math.min(512,bottom-y*512+1)))
  }
 }
 return rowsFor
}
