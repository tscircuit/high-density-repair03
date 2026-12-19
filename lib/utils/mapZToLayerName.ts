export type LayerName = "top" | "bottom" | `inner${number}`

export const mapZToLayerName = (z: number, layerCount: number) => {
  if (!Number.isInteger(layerCount) || layerCount < 1) {
    throw new RangeError(`Invalid layerCount: ${layerCount}`)
  }
  if (!Number.isInteger(z) || z < 0 || z >= layerCount) {
    throw new RangeError(
      `Invalid layer index z=${z} for layerCount=${layerCount}`,
    )
  }
  if (z === 0) return "top"
  if (z === layerCount - 1) return "bottom"
  return `inner${z}`
}
