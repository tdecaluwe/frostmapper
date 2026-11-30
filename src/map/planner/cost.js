const RAD = Math.PI / 180

export const trackSensitivity = percent => 1 / Math.hypot(1, percent / 100)
export const terrainSensitivity = degrees => Math.cos(degrees * RAD)

export const PRESETS = {
 direct: {elevation: 0, track: 0, terrain: 0, traverse: false},
 traverse: {elevation: 0, track: 0, terrain: 0, traverse: true},
 hiking: {elevation: 4, track: trackSensitivity(30), terrain: terrainSensitivity(40), traverse: false},
 crosscountry: {elevation: 6, track: trackSensitivity(15), terrain: terrainSensitivity(25), traverse: false},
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
