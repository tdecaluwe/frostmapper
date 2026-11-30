struct Config { tileX: u32, tileY: u32, steps: u32, directions: u32, mercator: f32, unused: f32, pad: vec2u }
struct Sample { x: f32, y: f32, inverseScale: f32, inverseSin: f32, drop: f32, level: u32 }
const PI = 3.141592653589793;
const R = 6371008.8;
const PIXEL = 2.0 * PI / 1048576.0;
const SIDE = 64u;

@group(0) @binding(0) var<uniform> cfg: Config;
@group(0) @binding(1) var<storage, read> schedule: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> plan: array<Sample>;
@group(0) @binding(3) var<storage, read> atlas: array<f32>;
@group(0) @binding(4) var<storage, read> locations: array<vec4f>;
@group(0) @binding(5) var<storage, read> directory: array<i32>;
@group(0) @binding(6) var<storage, read> solar: array<f32>;
@group(0) @binding(7) var<storage, read_write> fractions: array<f32>;
@group(0) @binding(8) var<storage, read_write> pixels: array<f32>;

@compute @workgroup_size(64)
fn planRays(@builtin(global_invocation_id) id: vec3u) {
 let i = id.x;
 if (i >= SIDE * cfg.directions * cfg.steps) { return; }
 let localRow = i / (cfg.directions * cfg.steps);
 let row = localRow + cfg.tileY * SIDE;
 let direction = (i / cfg.steps) % cfg.directions;
 let info = schedule[row * cfg.steps + i % cfg.steps];
 let level = u32(info.z);
 if (info.y == 0.0) {
  plan[i] = Sample(0.0,0.0,0.0,0.0,0.0,0u);
  return;
 }
 let y0 = f32(row * 4u) + 2.5;
 let lat = atan(sinh(cfg.mercator - y0 * PIXEL));
 let angle = (f32(direction / 2u) + 0.5) * PI / f32(cfg.directions);
 let east = select(-sin(angle),sin(angle),(direction & 1u) == 1u);
 let north = -cos(angle);
 let sinLat = sin(lat);
 let cosLat = cos(lat);
 let sinArc = sin(info.x);
 let halfSin = sin(info.x * 0.5);
 let drop = 2.0 * halfSin * halfSin;
 let deltaSin = cosLat * sinArc * north - sinLat * drop;
 let lon = atan2(east * sinArc * cosLat, cosLat * cosLat - drop - sinLat * deltaSin);
 let a = deltaSin / (cosLat * cosLat - sinLat * deltaSin);
 let a2 = a * a;
 let mercatorDelta = a * (1.0 + a2 * (1.0/3.0 + a2 * (1.0/5.0 + a2 * (1.0/7.0 + a2/9.0))));
 let local = locations[level].xy;
 let deltaX = f32(cfg.tileX * 256u) + lon / PIXEL;
 let deltaY = y0 - mercatorDelta / PIXEL;
 plan[i] = Sample(local.x + deltaX * info.y, local.y + deltaY * info.y, info.y, 1.0 / sinArc, drop, level);
}

fn sampleDEM(level: u32, x: f32, y: f32) -> f32 {
 let point = vec2i(floor(vec2f(x,y)));
 if (any(point < vec2i(0)) || any(point >= vec2i(1024))) { return -99999.0; }
 let tile = directory[i32(level) * 16 + (point.y / 256) * 4 + point.x / 256];
 if (tile < 0) { return -99999.0; }
 return atlas[tile * 65536 + (point.y % 256) * 256 + (point.x % 256)];
}

@compute @workgroup_size(64)
fn scanHorizons(@builtin(global_invocation_id) id: vec3u) {
 let i = id.x;
 if (i >= SIDE * SIDE * cfg.directions) { return; }
 let col = i % SIDE;
 let row = i / (SIDE * cfg.directions);
 let ray = i / SIDE;
 let direction = ray % cfg.directions;
 let offset = locations[0].xy;
 let x = f32(4u * col) + 2.5;
 let receiver = sampleDEM(0u,offset.x + f32(cfg.tileX * 256u) + x,
  offset.y + f32(cfg.tileY * 256u + 4u * row) + 2.5);
 if (receiver < -90000.0) { fractions[i] = -1.0; return; }
 var horizon = 0.0;
 var missing = false;
 for (var step = 0u; step < cfg.steps; step++) {
  let s = plan[ray * cfg.steps + step];
  if (s.inverseScale == 0.0) { break; }
  let sample = sampleDEM(s.level,s.x + x * s.inverseScale,s.y);
  if (sample < -90000.0) { missing = true; continue; }
  let height = max(0.0,sample);
  let rise = ((height - max(0.0,receiver)) / (R + height) - s.drop) * s.inverseSin;
  horizon = max(horizon,rise);
 }
 let table = ((cfg.tileY * SIDE + row) * cfg.directions + direction) * 181u;
 let angle = clamp(atan(horizon) * (360.0 / PI),0.0,180.0);
 let low = u32(angle);
 let fraction = mix(solar[table+low],solar[table+min(180u,low+1u)],angle-f32(low));
 fractions[i] = select(fraction,-1.0,missing && fraction < solar[table+180u]);
}

@compute @workgroup_size(64)
fn sumLoss(@builtin(global_invocation_id) id: vec3u) {
 let i = id.x;
 if (i >= SIDE * SIDE) { return; }
 let row = i / SIDE;
 let col = i % SIDE;
 let base = row * SIDE * cfg.directions + col;
 var fraction = 0.0;
 for (var direction = 0u; direction < cfg.directions; direction++) {
  let value = fractions[base + direction * SIDE];
  if (value < 0.0) { pixels[i] = -1.0; return; }
  fraction += value;
 }
 pixels[i] = min(1.0,fraction);
}
