struct Config { steps: u32, levels: u32, pixelAngle: f32, firstRow: u32 }
struct Sample { x: f32, y: f32, inverseScale: f32, inverseSin: f32, drop: f32, level: u32 }
const PI = 3.141592653589793;
const R = 6371008.8;
const DIRECTIONS = 90u;
const GRID = 6i;
const SLOTS_PER_LEVEL = 36u;
const SIDE = 128u;
const ROWS_PER_PASS = 64u;

@group(0) @binding(0) var<uniform> cfg: Config;
@group(0) @binding(1) var<storage, read> schedule: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> plan: array<Sample>;
@group(0) @binding(3) var<storage, read> atlas: array<f32>;
@group(0) @binding(4) var<storage, read> locations: array<vec4f>;
@group(0) @binding(5) var<storage, read> directory: array<i32>;
@group(0) @binding(6) var<storage, read> solar: array<f32>;
@group(0) @binding(7) var<storage, read_write> fractions: array<f32>;
@group(0) @binding(8) var<storage, read_write> pixels: array<f32>;
@group(0) @binding(9) var<storage, read_write> needed: array<atomic<u32>>;
@group(0) @binding(10) var<storage, read> latitudes: array<vec2f>;

fn squareSlot(level: u32, x: i32, y: i32) -> u32 {
 return level * SLOTS_PER_LEVEL + u32(y*GRID+x);
}

@compute @workgroup_size(64)
fn planRays(@builtin(global_invocation_id) id: vec3u) {
 let i = id.x;
 if (i >= ROWS_PER_PASS * DIRECTIONS * cfg.steps) { return; }
 let row = i / (DIRECTIONS * cfg.steps) + cfg.firstRow;
 let direction = (i / cfg.steps) % DIRECTIONS;
 let info = schedule[row * cfg.steps + i % cfg.steps];
 let level = u32(info.z);
 if (info.y == 0.0 || solar[(row * DIRECTIONS + direction) * 181u + 180u] == 0.0) {
  plan[i] = Sample(0.0,0.0,0.0,0.0,0.0,0u);
  return;
 }
 let y0 = f32(row * 2u) + 1.5;
 let angle = (f32(direction / 2u) + 0.5) * PI / f32(DIRECTIONS);
 let east = select(-sin(angle),sin(angle),(direction & 1u) == 1u);
 let sinLat = latitudes[row].x;
 let cosLat = latitudes[row].y;
 let north = select(-cos(angle),cos(angle),sinLat < 0.0);
 let sinArc = sin(info.x);
 let halfSin = sin(info.x * 0.5);
 let drop = 2.0 * halfSin * halfSin;
 let deltaSin = cosLat * sinArc * north - sinLat * drop;
 let lon = atan2(east * sinArc * cosLat, cosLat * cosLat - drop - sinLat * deltaSin);
 let a = deltaSin / (cosLat * cosLat - sinLat * deltaSin);
 let a2 = a * a;
 var mercatorDelta: f32;
 if (abs(a) < 0.12) {
  mercatorDelta = a * (1.0 + a2 * (1.0/3.0 + a2 * (1.0/5.0 + a2 * (1.0/7.0 + a2/9.0))));
 } else {
  mercatorDelta = atanh(a);
 }
 let location = locations[level];
 let x = location.x + (lon / cfg.pixelAngle) * info.y;
 let y = location.y + (y0 - mercatorDelta / cfg.pixelAngle) * info.y;
 if (y < location.z || y >= location.w) {
  // The source ends at the Web Mercator latitude limits.
  plan[i] = Sample(0.0,0.0,-1.0,0.0,0.0,0u);
  return;
 }
 plan[i] = Sample(x,y,info.y,1.0 / sinArc,drop,level);
}

@compute @workgroup_size(64)
fn markTerrain(@builtin(global_invocation_id) id: vec3u) {
 let ray = id.x;
 if (ray >= ROWS_PER_PASS*DIRECTIONS) { return; }
 var previousWest = 0xffffffffu;
 var previousEast = 0xffffffffu;
 for (var step = 0u; step < cfg.steps; step++) {
  let s = plan[ray*cfg.steps+step];
  if (s.inverseScale == 0.0) { break; }
  if (s.inverseScale < 0.0) { continue; }
  let tileY = i32(floor(s.y/256.0));
  let west = i32(floor((s.x+1.5*s.inverseScale)/256.0));
  let east = i32(floor((s.x+255.5*s.inverseScale)/256.0));
  if (tileY < 0 || tileY >= GRID || west < 0 || east >= GRID) {
   atomicStore(&needed[cfg.levels*SLOTS_PER_LEVEL],1u);
   return;
  }
  let westSlot = squareSlot(s.level,west,tileY);
  let eastSlot = squareSlot(s.level,east,tileY);
  if (westSlot != previousWest) {
   atomicStore(&needed[westSlot],1u);
   previousWest = westSlot;
  }
  if (eastSlot != previousEast && eastSlot != westSlot) {
   atomicStore(&needed[eastSlot],1u);
  }
  previousEast = eastSlot;
 }
}

fn sampleDEM(level: u32, x: f32, y: f32) -> f32 {
 let point = vec2i(floor(vec2f(x,y)));
 if (any(point < vec2i(0)) || any(point >= vec2i(GRID*256))) { return -99999.0; }
 let tile = directory[squareSlot(level,point.x/256,point.y/256)];
 if (tile < 0) { return -99999.0; }
 return atlas[tile * 65536 + (point.y % 256) * 256 + (point.x % 256)];
}

@compute @workgroup_size(64)
fn scanHorizons(@builtin(global_invocation_id) id: vec3u) {
 let i = id.x;
 if (i >= ROWS_PER_PASS * SIDE * DIRECTIONS) { return; }
 let col = i % SIDE;
 let row = i / (SIDE * DIRECTIONS) + cfg.firstRow;
 let ray = i / SIDE;
 let direction = ray % DIRECTIONS;
 let offset = locations[0].xy;
 let x = f32(2u * col) + 1.5;
 let receiver = sampleDEM(0u,offset.x + x,offset.y + f32(2u * row) + 1.5);
 if (receiver < -90000.0) { fractions[i] = -1.0; return; }
 let table = (row * DIRECTIONS + direction) * 181u;
 if (solar[table+180u] == 0.0) { fractions[i] = 0.0; return; }
 var horizon = 0.0;
 var missing = false;
 for (var step = 0u; step < cfg.steps; step++) {
  let s = plan[ray * cfg.steps + step];
  if (s.inverseScale == 0.0) { break; }
  if (s.inverseScale < 0.0) { continue; }
  let sample = sampleDEM(s.level,s.x + x * s.inverseScale,s.y);
  if (sample < -90000.0) { missing = true; continue; }
  let height = max(0.0,sample);
  let rise = ((height - max(0.0,receiver)) / (R + height) - s.drop) * s.inverseSin;
  horizon = max(horizon,rise);
 }
 let angle = clamp(atan(horizon) * (360.0 / PI),0.0,180.0);
 let low = u32(angle);
 let fraction = mix(solar[table+low],solar[table+min(180u,low+1u)],angle-f32(low));
 fractions[i] = select(fraction,-1.0,missing && fraction < solar[table+180u]);
}

@compute @workgroup_size(64)
fn sumLoss(@builtin(global_invocation_id) id: vec3u) {
 let i = id.x;
 if (i >= ROWS_PER_PASS * SIDE) { return; }
 let row = i / SIDE;
 let col = i % SIDE;
 let base = row * SIDE * DIRECTIONS + col;
 var fraction = 0.0;
 for (var direction = 0u; direction < DIRECTIONS; direction++) {
  let value = fractions[base + direction * SIDE];
  if (value < 0.0) { pixels[i] = -1.0; return; }
  fraction += value;
 }
 pixels[i] = min(1.0,fraction);
}
