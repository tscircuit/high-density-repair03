import type { HighDensityRoute, Jumper } from "../../types/high-density-types"

const haveSameJumpers = (
  left: Jumper[] | undefined,
  right: Jumper[] | undefined,
): boolean => {
  if (left === right) return true
  if (!left || !right || left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!
    const b = right[index]!
    if (
      a.route_type !== b.route_type ||
      a.footprint !== b.footprint ||
      a.start.x !== b.start.x ||
      a.start.y !== b.start.y ||
      a.end.x !== b.end.x ||
      a.end.y !== b.end.y
    ) {
      return false
    }
  }
  return true
}

/** Compare successive force proposals from the same incumbent without hashing. */
export const haveSameForceCandidateGeometry = (
  left: HighDensityRoute[],
  right: HighDensityRoute[],
): boolean => {
  if (left.length !== right.length) return false
  for (let routeIndex = 0; routeIndex < left.length; routeIndex++) {
    const a = left[routeIndex]!
    const b = right[routeIndex]!
    if (
      a.connectionName !== b.connectionName ||
      a.rootConnectionName !== b.rootConnectionName ||
      a.traceThickness !== b.traceThickness ||
      a.viaDiameter !== b.viaDiameter ||
      !haveSameJumpers(a.jumpers, b.jumpers) ||
      a.route.length !== b.route.length ||
      a.vias.length !== b.vias.length
    ) {
      return false
    }
    for (let pointIndex = 0; pointIndex < a.route.length; pointIndex++) {
      const p = a.route[pointIndex]!
      const q = b.route[pointIndex]!
      if (
        p.x !== q.x ||
        p.y !== q.y ||
        p.z !== q.z ||
        p.pcb_port_id !== q.pcb_port_id ||
        p.insideJumperPad !== q.insideJumperPad ||
        p.toNextSegmentType !== q.toNextSegmentType
      ) {
        return false
      }
    }
    for (let viaIndex = 0; viaIndex < a.vias.length; viaIndex++) {
      if (
        a.vias[viaIndex]!.x !== b.vias[viaIndex]!.x ||
        a.vias[viaIndex]!.y !== b.vias[viaIndex]!.y
      ) {
        return false
      }
    }
  }
  return true
}
