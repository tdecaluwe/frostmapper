const RAD = Math.PI / 180

export const trackSensitivity = percent => 1 / Math.hypot(1, percent / 100)
export const terrainSensitivity = degrees => Math.cos(degrees * RAD)

export const PRESETS = {
 direct: {elevation: 0, track: 0, terrain: 0, traverse: false},
 traverse: {elevation: 0, track: 0, terrain: 0, traverse: true},
 hiking: {elevation: 4, track: trackSensitivity(30), terrain: terrainSensitivity(40), traverse: false},
 // Fixed: a metre of height change costs as much as 10 m of distance, the
 // grade along the track is free, and terrain costs double at 14° ground slope.
 crosscountry: {elevation: 10, track: 0, terrain: terrainSensitivity(14), traverse: false},
 // Fixed values (first fitted to the Tafjord ski trek tracks, no longer refitted):
 // a metre of height change costs as much as 24 m of distance, the grade
 // along the track is free, and terrain costs double at 15° ground slope.
 skitour: {elevation: 24, track: 0, terrain: terrainSensitivity(15), traverse: false},
}

export const PRESET_LABELS = {
 direct: 'Crow fly', traverse: 'Traverse', hiking: 'Hiking', crosscountry: 'Crosscountry', skitour: 'Ski touring',
}

export function doublingGrade(sensitivity) {
 return sensitivity === 0 ? Infinity : 100 * Math.sqrt(1 - sensitivity ** 2) / sensitivity
}

export function doublingAngle(sensitivity) {
 return Math.acos(sensitivity) / RAD
}

export function steepnessSurcharge(percentGrade, threshold) {
 // Bound the exponent to keep even extreme slopes finite and comparable.
 return Math.expm1(Math.min(650, Math.LN2 * (percentGrade / threshold) ** 4))
}

export function isDirect(cost) {
 return !cost.traverse && cost.elevation === 0 && cost.track === 0 && cost.terrain === 0
}

// Track grade uses height change along the leg. Terrain surcharge uses the
// full ground slope, regardless of the direction of travel, and applies to
// both the distance and the climb: steep ground makes every metre of height
// change dearer too, so avoiding it never pays for itself in extra ascent.
export function distanceCost(weights, finiteTrackGrade = false) {
 // With track steepness off, a finite track grade has no surcharge.
 if (weights.track === 0) return (distance, absoluteChange, terrainSurcharge) => {
  if (!finiteTrackGrade && !Number.isFinite(100 * absoluteChange / distance)) return NaN
  return distance * (1 + terrainSurcharge) + weights.elevation * absoluteChange * (1 + terrainSurcharge)
 }
 const trackThreshold = doublingGrade(weights.track)
 return (distance, absoluteChange, terrainSurcharge) =>
  distance * (1 + terrainSurcharge + steepnessSurcharge(100 * absoluteChange / distance, trackThreshold))
   + weights.elevation * absoluteChange * (1 + terrainSurcharge)
}
