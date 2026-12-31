import {createElevationLoader} from './elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {elevationTiles} from './elevation-level.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {workerPool} from '../../workers/pool.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {EARTH_RADIUS} from './winter-sun.js?v=scheduler-v1'
import {ALTITUDE_STEPS, seasonalDaylight} from './seasonal-sun.js?v=scheduler-v1'

export const SEASONAL_TILE_SIZE = 128
const ROWS_PER_PASS = 64
const SPACING = 2
const DIRECTIONS = 180 / SPACING
const GRID = 6, SLOTS = GRID ** 2, MAX_LEVELS = 15
const DEM_PIXELS = 256 ** 2, SAMPLES_PER_PASS = SEASONAL_TILE_SIZE * ROWS_PER_PASS, ATLAS_TILES = 64
const FIELD_BYTES = (MAX_LEVELS * SLOTS + 1) * 4
const BEARING_ROWS = ROWS_PER_PASS * DIRECTIONS
const shaderUrl = new URL('./seasonal-horizon.wgsl?v=seasonal-inspect-v1', import.meta.url)
// Elevation from the shared level (elevation-level.js), decoded here.
// The seasonal layer owns the tiles it uses (its storage id).
const OWNER = 'Dark-season sun loss'
const elevation = createElevationLoader({cacheSize:64,maxConcurrent:8,fetchSource:(z,x,y)=>elevationTiles(workerPool()).source(z,x,y,{owner:OWNER})})
const wrap = (value, period) => ((value % period) + period) % period

export class WebGpuUnavailable extends Error {}

const latitudes = new Map()
// The distance schedule and sunlight table depend on latitude, so adjacent
// tiles can share these small inputs while the GPU generates their rays.
function rowInputs(z,y) {
 const key = z + '/' + y
 if (latitudes.has(key)) return latitudes.get(key)
 const world = 256 * 2 ** z
 const solar = new Float32Array(SEASONAL_TILE_SIZE * DIRECTIONS * (ALTITUDE_STEPS + 1))
 const angles = new Float32Array(SEASONAL_TILE_SIZE * 2)
 const rows = []
 let levels = 1
 for (let row = 0; row < SEASONAL_TILE_SIZE; row++) {
  const pixelY = y*256 + row*2 + 1.5
  const latitude = Math.atan(Math.sinh(Math.PI*(1-2*pixelY/world)))
  const cosLat = Math.cos(latitude), sinLat = Math.sin(latitude)
  angles.set([sinLat,cosLat],row*2)
  const {directions} = seasonalDaylight(latitude,{azimuthDegrees:SPACING})
  for (const {index,loss} of directions) {
   solar.set(loss,(row * DIRECTIONS + index) * (ALTITUDE_STEPS + 1))
  }
  const spacing = 2*Math.PI*EARTH_RADIUS*cosLat/world
  const rowSteps = []
  let level = 0, scale = 1
  for (let distance = .75 * spacing; distance <= 400000; distance += .75 * spacing * scale) {
   if (level < z && distance >= 48 * spacing * scale) { level++; scale *= 2 }
   const arc = distance / EARTH_RADIUS
   if (EARTH_RADIUS*(1/Math.cos(arc)-1)>9000) break
   rowSteps.push(arc,1/scale,level,0)
   levels = Math.max(levels,level+1)
  }
  rows.push(rowSteps)
 }
 const steps = Math.max(1,...rows.map(row=>row.length/4))
 const schedule = new Float32Array(SEASONAL_TILE_SIZE*steps*4)
 rows.forEach((row,index)=>schedule.set(row,index*steps*4))
 const value = {angles,solar,schedule,steps,levels,pixelAngle:2*Math.PI/world}
 latitudes.set(key,value)
 if (latitudes.size > 6) latitudes.delete(latitudes.keys().next().value)
 return value
}

export async function createSeasonalGpu(onLost) {
 if (!navigator.gpu) throw new WebGpuUnavailable('WebGPU is required for this layer.')
 let device
 try {
  const adapter = await navigator.gpu.requestAdapter({powerPreference:'high-performance'})
  if (!adapter) throw new Error('No WebGPU adapter available.')
  if (adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter) {
   throw new Error('A hardware WebGPU adapter is required.')
  }
  device = await adapter.requestDevice()
  const response = await fetch(shaderUrl)
  if (!response.ok) throw new Error('Shader request failed (HTTP ' + response.status + ').')
  const shader = device.createShaderModule({code:await response.text()})
  const [planner,marker,scanner,reducer] = await Promise.all(['planRays','markTerrain','scanHorizons','sumLoss'].map(entryPoint=>
   device.createComputePipelineAsync({layout:'auto',compute:{module:shader,entryPoint}})))
  return renderer(device,{planner,marker,scanner,reducer},onLost)
 } catch (error) {
  device?.destroy()
  throw new WebGpuUnavailable('WebGPU could not start. ' + error.message)
 }
}

function renderer(device,{planner,marker,scanner,reducer},onLost) {
 const use = GPUBufferUsage
 const create = (size,usage) => device.createBuffer({size,usage})
 const uniform = create(16,use.UNIFORM|use.COPY_DST)
 const angles = create(SEASONAL_TILE_SIZE*8,use.STORAGE|use.COPY_DST)
 const solar = create(SEASONAL_TILE_SIZE*DIRECTIONS*(ALTITUDE_STEPS+1)*4,use.STORAGE|use.COPY_DST)
 const locations = create(MAX_LEVELS*16,use.STORAGE|use.COPY_DST)
 const directory = create(FIELD_BYTES,use.STORAGE|use.COPY_DST)
 const required = create(FIELD_BYTES,use.STORAGE|use.COPY_SRC|use.COPY_DST)
 const requiredReadback = create(FIELD_BYTES,use.COPY_DST|use.MAP_READ)
 const atlas = create(ATLAS_TILES*DEM_PIXELS*4,use.STORAGE|use.COPY_DST)
 const fractions = create(BEARING_ROWS*SEASONAL_TILE_SIZE*4,use.STORAGE)
 const output = create(SAMPLES_PER_PASS*4,use.STORAGE|use.COPY_SRC)
 const outputReadback = create(SAMPLES_PER_PASS*4,use.COPY_DST|use.MAP_READ)
 const slots = new Map()
 let plan, schedule, capacity = 0, groups, lost = false
 device.lost.then(({message})=>{
  lost = true
  onLost(new WebGpuUnavailable('WebGPU was disconnected.'+(message?' '+message:'')))
 })

 const write = (target,values,offset=0)=>device.queue.writeBuffer(target,offset,values)
 function group(pipeline,bindings) {
  return device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
   entries:bindings.map(([binding,buffer])=>({binding,resource:{buffer}}))})
 }

 function ensurePlan(steps) {
  if (steps <= capacity) return
  const bytes = BEARING_ROWS*steps*24
  if (bytes > device.limits.maxStorageBufferBindingSize || Math.ceil(BEARING_ROWS*steps/64) > device.limits.maxComputeWorkgroupsPerDimension) {
   throw new WebGpuUnavailable('This GPU cannot fit a seasonal terrain tile.')
  }
  schedule?.destroy()
  plan?.destroy()
  schedule = create(SEASONAL_TILE_SIZE*steps*16,use.STORAGE|use.COPY_DST)
  plan = create(bytes,use.STORAGE)
  groups = {
   planner:group(planner,[[0,uniform],[1,schedule],[2,plan],[4,locations],[6,solar],[10,angles]]),
   marker:group(marker,[[0,uniform],[2,plan],[4,locations],[9,required]]),
   scanner:group(scanner,[[0,uniform],[2,plan],[3,atlas],[4,locations],[5,directory],[6,solar],[7,fractions]]),
   reducer:group(reducer,[[7,fractions],[8,output]]),
  }
  capacity = steps
 }

 function dispatch(encoder,pipeline,bindings,work) {
  const pass = encoder.beginComputePass()
  pass.setPipeline(pipeline)
  pass.setBindGroup(0,bindings)
  pass.dispatchWorkgroups(Math.ceil(work/64))
  pass.end()
 }

 async function read(encoder,source,target,bytes,Type) {
  encoder.copyBufferToBuffer(source,0,target,0,bytes)
  device.queue.submit([encoder.finish()])
  await target.mapAsync(GPUMapMode.READ)
  try {
   if (lost) throw new WebGpuUnavailable('WebGPU was disconnected.')
   return new Type(target.getMappedRange()).slice()
  } finally { target.unmap() }
 }

 async function uploadTerrain(keys) {
  const missing = keys.filter(entry=>!slots.has(entry.key))
  if (keys.length > ATLAS_TILES) throw new Error('The terrain footprint exceeds the GPU tile cache.')
  const requested = new Set(keys.map(entry=>entry.key))
  const fetched = await Promise.all(missing.map(async ({z,x,y})=>elevation(z,x,y,undefined,OWNER)))
  for (let i = 0; i < missing.length; i++) {
   const {key} = missing[i]
   let slot = slots.size
   if (slots.size === ATLAS_TILES) {
    const evict = [...slots.keys()].find(candidate=>!requested.has(candidate))
    slot = slots.get(evict)
    slots.delete(evict)
   }
   const heights = fetched[i]
   const data = heights.every(Number.isFinite) ? heights :
    Float32Array.from(heights,value=>Number.isFinite(value)?value:-99999)
   write(atlas,data,slot*DEM_PIXELS*4)
   slots.set(key,slot)
  }
 }

 return async function render(z,x,y) {
  if (lost) throw new WebGpuUnavailable('WebGPU was disconnected.')
  x = wrap(x,2**z)
  const {steps,levels,pixelAngle,solar:daylight,schedule:stepData,angles:lat}=rowInputs(z,y)
  ensurePlan(steps)
  const bytes = (levels*SLOTS+1)*4
  const settings = new ArrayBuffer(16)
  new Uint32Array(settings).set([steps,levels])
  new Float32Array(settings)[2] = pixelAngle
  write(angles,lat)
  write(solar,daylight)
  write(schedule,stepData)
  const origins = new Float32Array(levels*4)
  const tileOrigins = []
  for (let level = 0; level < levels; level++) {
   const scale=2**level, tx=Math.floor(x/scale)-2, ty=Math.floor(y/scale)-2
   tileOrigins.push([tx,ty])
   origins.set([x*256/scale-tx*256,y*256/scale-ty*256,-ty*256,(2**(z-level)-ty)*256],level*4)
  }
  write(locations,origins)

  const pixels = new Float32Array(SEASONAL_TILE_SIZE ** 2)
  // Reuse the same ray-plan allocation for the top and bottom halves.
  for (let firstRow = 0; firstRow < SEASONAL_TILE_SIZE; firstRow += ROWS_PER_PASS) {
   new Uint32Array(settings)[3] = firstRow
   write(uniform,settings)
   const first = device.createCommandEncoder()
   first.clearBuffer(required,0,bytes)
   dispatch(first,planner,groups.planner,BEARING_ROWS*steps)
   dispatch(first,marker,groups.marker,BEARING_ROWS)
   const flags = await read(first,required,requiredReadback,bytes,Uint32Array)
   if (flags[levels*SLOTS]) throw new Error('A terrain ray went outside the tile directory.')
   // The receiver tile is needed even if every solar direction is inactive.
   flags[2*GRID+2] = 1
   const keys = new Map(), entries = []
   for (let i = 0; i < levels*SLOTS; i++) {
    if (!flags[i]) continue
    const level=Math.floor(i/SLOTS), local=i%SLOTS, zoom=z-level
    const tx=wrap(tileOrigins[level][0]+local%GRID,2**zoom)
    const ty=tileOrigins[level][1]+Math.floor(local/GRID)
    const key=zoom+'/'+tx+'/'+ty
    keys.set(key,{key,z:zoom,x:tx,y:ty})
    entries.push({i,key})
   }
   await uploadTerrain([...keys.values()])
   const tileDirectory = new Int32Array(levels*SLOTS).fill(-1)
   for (const {i,key} of entries) tileDirectory[i] = slots.get(key)
   write(directory,tileDirectory)

   const second = device.createCommandEncoder()
   dispatch(second,scanner,groups.scanner,BEARING_ROWS*SEASONAL_TILE_SIZE)
   dispatch(second,reducer,groups.reducer,SAMPLES_PER_PASS)
   const strip = await read(second,output,outputReadback,SAMPLES_PER_PASS*4,Float32Array)
   pixels.set(strip,firstRow*SEASONAL_TILE_SIZE)
  }
  return pixels
 }
}
