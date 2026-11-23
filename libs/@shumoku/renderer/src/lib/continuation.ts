import {
  type Node,
  type Position,
  type ResolvedEdge,
  type ResolvedLayout,
  routeContinuationStub,
  type Subgraph,
} from '@shumoku/core'
import { polylinePath } from './svg-coords'

export interface ContinuationGeometry {
  label: string
  displayLabel: string
  badgeWidth: number
  path: string
  ends: Array<{ x: number; y: number; badgeX: number; badgeY: number }>
  segments: Position[][]
}

/** Two visual stubs of one logical link; the missing middle is intentional. */
export function continuationGeometry(
  edge: ResolvedEdge,
  nodes?: Map<string, Node>,
  subgraphs?: Map<string, Subgraph>,
): ContinuationGeometry | null {
  const value = edge.link?.metadata?.['continuation']
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const config = value as {
    enabled?: unknown
    label?: unknown
    length?: unknown
    source?: unknown
    destination?: unknown
    sourceRelative?: unknown
    destinationRelative?: unknown
  }
  if (config.enabled !== true || typeof config.label !== 'string' || !config.label.trim())
    return null
  if (!edge.fromPort || !edge.toPort) return null
  const label = config.label.trim()
  const glyphs = Array.from(label)
  const displayLabel = glyphs.length > 15 ? `${glyphs.slice(0, 14).join('')}…` : label
  // A conservative width estimate works in both browser and static exports.
  // Keep short ASCII markers at their historic 68-unit width.
  const badgeWidth = Math.max(
    68,
    Array.from(displayLabel).reduce(
      (width, glyph) => width + ((glyph.codePointAt(0) ?? 0) < 128 ? 8 : 9),
      16,
    ),
  )
  const badgeExtra = (badgeWidth - 68) / 2
  const length =
    typeof config.length === 'number' && Number.isFinite(config.length)
      ? Math.max(28, Math.min(160, config.length))
      : 48
  const end = (port: NonNullable<typeof edge.fromPort>, position: unknown, relative: unknown) => {
    const { x, y } = port.absolutePosition
    const normal =
      port.side === 'left'
        ? { x: -1, y: 0 }
        : port.side === 'top'
          ? { x: 0, y: -1 }
          : port.side === 'bottom'
            ? { x: 0, y: 1 }
            : { x: 1, y: 0 }
    const placed: Position | null =
      relative &&
      typeof relative === 'object' &&
      'x' in relative &&
      'y' in relative &&
      typeof relative.x === 'number' &&
      typeof relative.y === 'number' &&
      Number.isFinite(relative.x) &&
      Number.isFinite(relative.y)
        ? { x: x + relative.x, y: y + relative.y }
        : position &&
            typeof position === 'object' &&
            'x' in position &&
            'y' in position &&
            typeof position.x === 'number' &&
            typeof position.y === 'number' &&
            Number.isFinite(position.x) &&
            Number.isFinite(position.y)
          ? { x: position.x, y: position.y }
          : null
    const badgeX = placed?.x ?? x + normal.x * (length + 30 + badgeExtra)
    const badgeY = placed?.y ?? y + normal.y * (length + 30 + badgeExtra)
    const dx = badgeX - x
    const dy = badgeY - y
    const distance = Math.hypot(dx, dy)
    const stubLength = Math.max(0, distance - 30 - badgeExtra)
    const direction = distance > 0 ? { x: dx / distance, y: dy / distance } : normal
    return {
      x: x + direction.x * stubLength,
      y: y + direction.y * stubLength,
      badgeX,
      badgeY,
      startX: x,
      startY: y,
    }
  }
  const from = end(edge.fromPort, config.source, config.sourceRelative)
  const to = end(edge.toPort, config.destination, config.destinationRelative)
  const segments: Position[][] = [
    nodes && subgraphs
      ? routeContinuationStub(edge, 'source', { x: from.x, y: from.y }, nodes, subgraphs)
      : [
          { x: from.startX, y: from.startY },
          { x: from.x, y: from.y },
        ],
    nodes && subgraphs
      ? routeContinuationStub(edge, 'destination', { x: to.x, y: to.y }, nodes, subgraphs)
      : [
          { x: to.startX, y: to.startY },
          { x: to.x, y: to.y },
        ],
  ]
  return {
    label,
    displayLabel,
    badgeWidth,
    path: segments.map((points) => polylinePath(points, 12)).join(' '),
    ends: [from, to],
    segments,
  }
}

/** Include movable continuation badges when fitting an exported diagram. */
export function continuationBounds(layout: ResolvedLayout) {
  return continuationBoundsFromEdges(
    layout.bounds,
    layout.edges.values(),
    layout.nodes,
    layout.subgraphs,
  )
}

/** Use the same fit bounds for the interactive canvas and static exports. */
export function continuationBoundsFromEdges(
  bounds: { x: number; y: number; width: number; height: number },
  edges: Iterable<ResolvedEdge>,
  nodes?: Map<string, Node>,
  subgraphs?: Map<string, Subgraph>,
) {
  const { x, y, width, height } = bounds
  let minX = x
  let minY = y
  let maxX = x + width
  let maxY = y + height
  for (const edge of edges) {
    const geometry = continuationGeometry(edge, nodes, subgraphs)
    if (!geometry) continue
    for (const end of geometry.ends) {
      minX = Math.min(minX, end.badgeX - geometry.badgeWidth / 2 - 2, end.x)
      minY = Math.min(minY, end.badgeY - 12, end.y)
      maxX = Math.max(maxX, end.badgeX + geometry.badgeWidth / 2 + 2, end.x)
      maxY = Math.max(maxY, end.badgeY + 12, end.y)
    }
    for (const point of geometry.segments.flat()) {
      minX = Math.min(minX, point.x)
      minY = Math.min(minY, point.y)
      maxX = Math.max(maxX, point.x)
      maxY = Math.max(maxY, point.y)
    }
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}
