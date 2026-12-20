/** Center of the visible area relative to the selected node (or the root),
 * in unscaled map coordinates. A focused branch has its own layout. */
export interface MapViewport {
  x: number
  y: number
  scale: number
  nodeId: string | null
  branchId: string | null
}

function validId(id: unknown): boolean {
  return id === null || (typeof id === 'string' && id.length > 0 && id.length <= 512
    && !/[\u0000\uD800-\uDFFF]/u.test(id) && new TextEncoder().encode(id).length <= 512)
}

export function isMapViewport(value: unknown): value is MapViewport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (Object.keys(value).length !== 5 ||
    !['x', 'y', 'scale', 'nodeId', 'branchId'].every(key => Object.hasOwn(value, key))) return false
  const { x, y, scale, nodeId, branchId } = value as MapViewport
  return Number.isFinite(x) && Math.abs(x) <= 1e8 && Number.isFinite(y) && Math.abs(y) <= 1e8
    && Number.isFinite(scale) && scale >= 0.2 && scale <= 1.4 && validId(nodeId) && validId(branchId)
}
