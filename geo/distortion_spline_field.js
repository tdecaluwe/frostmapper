// A DistortionField (distortion_field.js) as the generic field TriangularSpline.build takes (spline/README.md,
// "Fields"): its values, the evaluation error, the proved 4th-derivative bounds of distortion_bounds.js, and its domain.
// Read through the field's public API only (serialize(), extent, coordinate, at / unclipped / domainParts / boundary).
//
//   TriangularSpline.build(distortionSplineField(field), {tolerance})
//
// Target coordinates: values from field.at; the domain from the field's certified boundary curves (field.boundary()),
//   carried in the spline's data.
// Source coordinates: values from field.unclipped (defined past the domain's edge), the domain as a predicate from
//   field.domainParts (every part ≤ 0: inside). Not in the data: TriangularSpline.fromData(data, {inside:
//   distortionSplineField(field).domain.inside}).
import {kModel} from './distortion_bounds.js'

/** |at(p) − f(p)|: the stencil's truncation and the projections' rounding, measured up to ~2–5e-6 away from singular points. */
export const DISTORTION_EVAL_ERROR = 5e-6

// DistortionField's stencil constants (its STENCIL_* statics and default relative step), for the K model's cap
const stencilOf = field => { const C = field.constructor, e = field.extent
  return {step: 2.5e-6 * Math.max(e[2] - e[0], e[3] - e[1]), curvature: C.STENCIL_CURVATURE ?? .02, k4: C.STENCIL_K4 ?? 256, accuracy: C.STENCIL_ACCURACY ?? 1e-6} }

/** The spline field of a DistortionField: {at, extent, evalErr, K4Box?, K4BoxRefine?, isotropic?, K5Box?, domain?}. */
export function distortionSplineField(field) {
  const {target, source, coordinate, targetDefinition, sourceDefinition} = field.serialize()
  const definition = code => code === target ? targetDefinition : code === source ? sourceDefinition : undefined
  const k = kModel({target, source, coordinate, definition, stencil: stencilOf(field)})
  const safe = g => p => { try { const v = g(p); return Number.isFinite(v) ? v : null } catch { return null } }
  const unclipped = typeof field.unclipped === 'function'
  const out = {at: unclipped ? safe(p => field.unclipped(p)) : safe(p => field.at(p)), extent: field.extent, evalErr: DISTORTION_EVAL_ERROR}
  if (k) {
    const model = k.model
    // the harmonic theta model's cells through the disc Taylor model (the plain interval cell where it throws)
    out.K4Box = typeof model.cellDT === 'function' && model.harmonic
      ? b => { try { return model.cellDT(b, 'both') } catch { return model.cell(b, 'both') } }
      : b => model.cell(b, 'both')
    // within the other projection's singular cap K is not used: each box's own enclosure only
    if (k.exclusion) out.K4BoxRefine = false
    // harmonic fields (|∂⁴ Re G| ≤ |G⁽⁴⁾| in every direction) and 1-D fields (f = h(y)): K bounds every directional 4th derivative
    out.isotropic = k.harmonic || !!model.yOnly
    if (k.harmonic && typeof model.cell5 === 'function') out.K5Box = b => model.cell5DT ? (() => { try { return model.cell5DT(b) } catch { return model.cell5(b) } })() : model.cell5(b)
  }
  if (unclipped) { if (typeof field.domainParts === 'function') out.domain = {inside: p => { let g; try { g = field.domainParts(p) } catch { g = null } return g === null ? true : g.every(v => v <= 0) }} }
  else if (typeof field.boundary === 'function') out.domain = {curves: field.boundary()}
  return out
}
