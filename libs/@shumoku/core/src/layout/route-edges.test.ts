// Lane offset router — invariant tests. The renderer collapses to a
// stub when ports are missing, so the test focus is on the lateral
// offset assignment: only edges sharing a port get an offset, the
// fan stays centred on zero, and lane order follows the peer's
// lateral coordinate so adjacent lanes never cross each other.

import { describe, expect, test } from 'vitest'
import type { Link, Node } from '../models/types.js'
import { bezierCurvePoints, bezierEdgePath } from './bezier-path.js'
import { resolveNodeSize } from './engine/index.js'
import type { ResolvedPort } from './resolved-types.js'
import { routeEdges, separateCoincidentDetours } from './route-edges.js'

function port(
  id: string,
  nodeId: string,
  x: number,
  y: number,
  side: ResolvedPort['side'],
): ResolvedPort {
  return {
    id,
    nodeId,
    label: id,
    absolutePosition: { x, y },
    side,
    size: { width: 6, height: 6 },
  }
}

function link(from: string, to: string): Link {
  const [fn, fp] = from.split(':')
  const [tn, tp] = to.split(':')
  return {
    from: { node: fn ?? '', port: fp ?? '' },
    to: { node: tn ?? '', port: tp ?? '' },
  }
}

function makePorts(entries: Array<[string, ResolvedPort]>): Map<string, ResolvedPort> {
  return new Map(entries)
}

const NOOP_NODES = new Map<string, Node>()

describe('routeEdges — obstacle avoidance', () => {
  const ports = makePorts([
    ['source:out', port('source:out', 'source', 0, 0, 'right')],
    ['target:in', port('target:in', 'target', 400, 200, 'left')],
  ])
  const obstacle = (id: string, x: number, y: number): Node => ({
    id,
    label: id,
    position: { x, y },
    size: { width: 80, height: 80 },
  })

  test('detours a diagonal connection around a node', async () => {
    const nodes = new Map([['middle', obstacle('middle', 200, 100)]])
    const edges = await routeEdges(nodes, ports, [link('source:out', 'target:in')])
    const points = [...edges.values()][0]?.route?.points
    expect(points?.length).toBeGreaterThan(2)
    for (const [i, a] of (points ?? []).entries()) {
      const b = points?.[i + 1]
      if (!b) continue
      expect(a.x === b.x || a.y === b.y).toBe(true)
      expect(
        a.x === b.x &&
          a.x > 160 &&
          a.x < 240 &&
          Math.max(a.y, b.y) > 60 &&
          Math.min(a.y, b.y) < 140,
      ).toBe(false)
      expect(
        a.y === b.y &&
          a.y > 60 &&
          a.y < 140 &&
          Math.max(a.x, b.x) > 160 &&
          Math.min(a.x, b.x) < 240,
      ).toBe(false)
    }
  })

  test('routes around a block close to an outgoing port when full clearance does not fit', async () => {
    const nodes = new Map([['near', obstacle('near', 55, 0)]])
    const edges = await routeEdges(nodes, ports, [link('source:out', 'target:in')])
    const points = [...edges.values()][0]?.route?.points
    expect(points?.length).toBeGreaterThan(2)
    for (const [index, a] of (points ?? []).entries()) {
      const b = points?.[index + 1]
      if (!b) continue
      const enters =
        a.x === b.x
          ? a.x > 15 && a.x < 95 && Math.max(a.y, b.y) > -40 && Math.min(a.y, b.y) < 40
          : a.y > -40 && a.y < 40 && Math.max(a.x, b.x) > 15 && Math.min(a.x, b.x) < 95
      expect(enters).toBe(false)
    }
  })

  test('leaves a shared left port before turning around its own card', async () => {
    const sharedPorts = makePorts([
      ['service:wt0', port('service:wt0', 'service', 0, 80, 'left')],
      ['lan:in', port('lan:in', 'lan', 300, 600, 'left')],
    ])
    const nodes = new Map<string, Node>([
      [
        'service',
        {
          id: 'service',
          label: 'NetBird service',
          position: { x: 100, y: 80 },
          size: { width: 200, height: 160 },
        },
      ],
    ])
    const edges = await routeEdges(nodes, sharedPorts, [link('service:wt0', 'lan:in')])
    const points = [...edges.values()][0]?.route?.points
    expect(points?.length).toBeGreaterThan(2)
    expect(points?.[0]).toEqual({ x: 0, y: 80 })
    expect(points?.[1]?.x).toBeLessThan(0)
    for (const [index, a] of (points ?? []).entries()) {
      const b = points?.[index + 1]
      if (!b) continue
      expect(a.x > 0 && a.x < 200 && a.y > 0 && a.y < 160).toBe(false)
      expect(b.x > 0 && b.x < 200 && b.y > 0 && b.y < 160).toBe(false)
    }
  })

  test('escapes only the source card, then curves past a neighboring service without crossing its link', async () => {
    const nodes = new Map<string, Node>([
      [
        'service',
        {
          id: 'service',
          label: 'NetBird',
          position: { x: 1400.92, y: 601.64 },
          size: { width: 237.96, height: 160 },
        },
      ],
      [
        'proxy',
        {
          id: 'proxy',
          label: 'HAProxy',
          position: { x: 1434.79, y: 1106.82 },
          size: { width: 270, height: 120 },
        },
      ],
    ])
    const ports = makePorts([
      ['service:wt0', port('service:wt0', 'service', 1281.94, 644.31, 'left')],
      ['lan:in', port('lan:in', 'lan', 1617.74, 1222.94, 'left')],
      ['wan:out', port('wan:out', 'wan', 1197.34, 1287.04, 'right')],
      ['proxy:in', port('proxy:in', 'proxy', 1299.79, 1106.82, 'left')],
    ])
    const edges = await routeEdges(nodes, ports, [
      { ...link('service:wt0', 'lan:in'), id: 'overlay' },
      {
        ...link('wan:out', 'proxy:in'),
        id: 'proxy-uplink',
        metadata: { routePolicy: 'under' },
      },
    ])
    const route = edges.get('overlay')?.route
    expect(route?.kind).toBe('smooth-detour')
    if (route?.kind !== 'smooth-detour') return
    expect(route.path).toContain(' C ')
    expect(route.points[0]).toEqual({ x: 1281.94, y: 644.31 })
    expect(route.points.at(-1)).toEqual({ x: 1617.74, y: 1222.94 })
    // The curve moves to the right before it reaches HAProxy's top edge.
    expect(
      route.points.some(
        (point) => point.x > 1299.79 && point.x < 1569.79 && point.y > 1046.82 && point.y < 1166.82,
      ),
    ).toBe(false)
    expect(route.points.some((point) => point.x > 1569.79 && point.y < 1046.82)).toBe(true)
  })

  test('uses the rendered size when an endpoint has no authored size', async () => {
    const service: Node = { id: 'service', label: 'OPNsense NetBird', position: { x: 0, y: 0 } }
    const size = resolveNodeSize(service)
    service.position = { x: size.width / 2, y: size.height / 2 }
    const target = { x: size.width + 100, y: size.height + 400 }
    // Both signs occur when the two layout engines measure long labels.
    for (const offset of [-10, 8]) {
      const source = { x: offset, y: size.height * 0.75 }
      const edges = await routeEdges(
        new Map([
          ['service', service],
          ['middle', obstacle('middle', target.x / 2, (source.y + target.y) / 2)],
        ]),
        makePorts([
          ['service:wt0', port('service:wt0', 'service', source.x, source.y, 'left')],
          ['lan:in', port('lan:in', 'lan', target.x, target.y, 'left')],
        ]),
        [{ ...link('service:wt0', 'lan:in'), metadata: { routeShape: 'straight' } }],
      )
      const points = [...edges.values()][0]?.route?.points
      expect(points?.length).toBeGreaterThan(2)
      expect(points?.[0]).toEqual(source)
      expect(points?.[1]?.x).toBeLessThan(source.x)
    }
  })

  test('keeps the smooth route when no node blocks it', async () => {
    const nodes = new Map([['far', obstacle('far', 600, 600)]])
    const edges = await routeEdges(nodes, ports, [link('source:out', 'target:in')])
    expect([...edges.values()][0]?.route).toBeUndefined()
  })

  test('all port-side pairs keep a free connection outside both endpoint cards', async () => {
    const sides = ['top', 'right', 'bottom', 'left'] as const
    const cards = new Map<string, Node>([
      [
        'source',
        {
          id: 'source',
          label: 'Source',
          position: { x: 60, y: 40 },
          size: { width: 120, height: 80 },
        },
      ],
      [
        'target',
        {
          id: 'target',
          label: 'Target',
          position: { x: 460, y: 340 },
          size: { width: 120, height: 80 },
        },
      ],
      [
        'middle',
        {
          id: 'middle',
          label: 'Middle',
          position: { x: 260, y: 190 },
          size: { width: 120, height: 80 },
        },
      ],
    ])
    const pointOnSide = (side: (typeof sides)[number], x: number, y: number) => {
      if (side === 'top') return { x, y: y - 40 }
      if (side === 'right') return { x: x + 60, y }
      if (side === 'bottom') return { x, y: y + 40 }
      return { x: x - 60, y }
    }
    const inside = (point: { x: number; y: number }, left: number, top: number) =>
      point.x > left + 1 && point.x < left + 119 && point.y > top + 1 && point.y < top + 79
    for (const fromSide of sides) {
      for (const toSide of sides) {
        const from = pointOnSide(fromSide, 60, 40)
        const to = pointOnSide(toSide, 460, 340)
        const sidePorts = makePorts([
          ['source:p', port('source:p', 'source', from.x, from.y, fromSide)],
          ['target:p', port('target:p', 'target', to.x, to.y, toSide)],
        ])
        const edge = [
          ...(await routeEdges(cards, sidePorts, [link('source:p', 'target:p')])).values(),
        ][0]
        expect(edge).toBeDefined()
        if (!edge) continue
        const curve = bezierCurvePoints(edge.fromPort, edge.toPort)
        const samples =
          edge.route?.points ??
          Array.from({ length: 33 }, (_unused, index) => {
            const t = index / 32
            const u = 1 - t
            return {
              x:
                u ** 3 * curve[0].x +
                3 * u ** 2 * t * curve[1].x +
                3 * u * t ** 2 * curve[2].x +
                t ** 3 * curve[3].x,
              y:
                u ** 3 * curve[0].y +
                3 * u ** 2 * t * curve[1].y +
                3 * u * t ** 2 * curve[2].y +
                t ** 3 * curve[3].y,
            }
          })
        const checkedPoints = samples.flatMap((start, index) => {
          const end = samples[index + 1]
          if (!end) return [start]
          return Array.from({ length: 9 }, (_unused, step) => ({
            x: start.x + ((end.x - start.x) * step) / 8,
            y: start.y + ((end.y - start.y) * step) / 8,
          }))
        })
        expect(
          checkedPoints.some((point) => inside(point, 0, 0)),
          `${fromSide} → ${toSide} enters source`,
        ).toBe(false)
        expect(
          checkedPoints.some((point) => inside(point, 400, 300)),
          `${fromSide} → ${toSide} enters target`,
        ).toBe(false)
        expect(
          checkedPoints.some((point) => inside(point, 200, 150)),
          `${fromSide} → ${toSide} enters middle`,
        ).toBe(false)
      }
    }
  })

  test('a long detour becomes a clear smooth curve after a port moves', async () => {
    const shifted = makePorts([
      ['service:wt0', port('service:wt0', 'service', 0, 0, 'bottom')],
      ['lan:in', port('lan:in', 'lan', 160, 500, 'left')],
    ])
    const nodes = new Map([
      [
        'near-default-curve',
        { ...obstacle('near-default-curve', 30, 390), label: 'x', size: { width: 50, height: 30 } },
      ],
    ])
    const edges = await routeEdges(nodes, shifted, [link('service:wt0', 'lan:in')])
    const route = [...edges.values()][0]?.route
    expect(route?.kind).toBe('smooth-detour')
    if (route?.kind !== 'smooth-detour') return
    expect(route.path).toContain(' C ')
    expect(route.points[0]).toEqual({ x: 0, y: 0 })
    expect(route.points.at(-1)).toEqual({ x: 160, y: 500 })
    expect(
      route.points.some((point) => point.x > 5 && point.x < 55 && point.y > 375 && point.y < 405),
    ).toBe(false)
  })

  test('a distant link curves into a bottom port from outside its card', async () => {
    const nodes = new Map<string, Node>([
      [
        'peers',
        {
          id: 'peers',
          label: 'NetBird peers',
          position: { x: -149.26, y: 119.51 },
          size: { width: 186, height: 112 },
        },
      ],
      [
        'service',
        {
          id: 'service',
          label: 'OPNsense NetBird',
          position: { x: 1226.17, y: 547.29 },
          size: { width: 255.3, height: 160 },
        },
      ],
    ])
    const ports = makePorts([
      ['peers:wg', port('peers:wg', 'peers', -64.38, 119.51, 'right')],
      ['service:wt0', port('service:wt0', 'service', 1226.17, 627.29, 'bottom')],
    ])
    const route = [
      ...(await routeEdges(nodes, ports, [link('peers:wg', 'service:wt0')])).values(),
    ][0]?.route
    expect(route?.kind).toBe('smooth-detour')
    if (route?.kind !== 'smooth-detour') return
    expect(route.path).toContain(' C ')
    expect(route.path).not.toContain(' Q ')
    expect(
      route.points.some(
        (point) => point.x > 1098.52 && point.x < 1353.82 && point.y > 467.29 && point.y < 627.29,
      ),
    ).toBe(false)
  })

  test('a long unavoidable detour uses broad safe rounded turns', async () => {
    const widePorts = makePorts([
      ['source:out', port('source:out', 'source', 0, 0, 'right')],
      ['target:in', port('target:in', 'target', 1000, 600, 'left')],
    ])
    const nodes = new Map([['middle', obstacle('middle', 500, 300)]])
    const edges = await routeEdges(nodes, widePorts, [link('source:out', 'target:in')])
    const route = [...edges.values()][0]?.route
    expect(route?.kind).toBe('smooth-detour')
    if (route?.kind !== 'smooth-detour') return
    expect(route.path).toContain(' Q ')
    expect(route.points[0]).toEqual({ x: 0, y: 0 })
    expect(route.points.at(-1)).toEqual({ x: 1000, y: 600 })
    expect(
      route.points.some(
        (point) => point.x > 460 && point.x < 540 && point.y > 260 && point.y < 340,
      ),
    ).toBe(false)
  })

  test('lets each link choose whether to pass under or avoid a blocking node', async () => {
    const nodes = new Map([['middle', obstacle('middle', 200, 100)]])
    const passing = {
      ...link('source:out', 'target:in'),
      metadata: { routePolicy: 'under' },
    }
    const avoiding = {
      ...link('source:out', 'target:in'),
      metadata: { routeMode: 'smooth', routePolicy: 'avoid' },
    }
    const under = await routeEdges(nodes, ports, [passing])
    const around = await routeEdges(nodes, ports, [avoiding])
    expect([...under.values()][0]?.route).toBeUndefined()
    expect([...around.values()][0]?.route?.points?.length).toBeGreaterThan(2)
  })

  test('uses a light pointer-move preview and restores obstacle routing when settled', async () => {
    const nodes = new Map([['middle', obstacle('middle', 200, 100)]])
    const connection = link('source:out', 'target:in')
    const preview = await routeEdges(nodes, ports, [connection], undefined, { preview: true })
    const settled = await routeEdges(nodes, ports, [connection])
    expect([...preview.values()][0]?.route).toBeUndefined()
    expect([...settled.values()][0]?.route?.points.length).toBeGreaterThan(2)
  })

  test('smooth describes the line shape, while an obstacle still requires a detour', async () => {
    const nodes = new Map([['middle', obstacle('middle', 200, 100)]])
    const smooth = await routeEdges(nodes, ports, [
      { ...link('source:out', 'target:in'), metadata: { routeMode: 'smooth' } },
    ])
    expect([...smooth.values()][0]?.route?.points?.length).toBeGreaterThan(2)
    expect([...smooth.values()][0]?.route).toMatchObject({ cornerRadius: 12 })
  })

  test('a straight connection stays straight in free space but avoids a blocking node', async () => {
    const straight = {
      ...link('source:out', 'target:in'),
      metadata: { routeShape: 'straight', routePolicy: 'avoid' },
    }
    const clear = await routeEdges(NOOP_NODES, ports, [straight])
    expect([...clear.values()][0]?.route).toBeUndefined()

    const nodes = new Map([['middle', obstacle('middle', 200, 100)]])
    const avoiding = await routeEdges(nodes, ports, [straight])
    expect([...avoiding.values()][0]?.route).toMatchObject({ cornerRadius: 12 })
    expect([...avoiding.values()][0]?.route?.points.length).toBeGreaterThan(2)

    const passing = await routeEdges(nodes, ports, [
      { ...straight, metadata: { routeShape: 'straight', routePolicy: 'under' } },
    ])
    expect([...passing.values()][0]?.route).toBeUndefined()
  })

  test('an external connection detours around the outermost foreign group', async () => {
    const horizontalPorts = makePorts([
      ['source:out', port('source:out', 'source', 0, 100, 'right')],
      ['target:in', port('target:in', 'target', 400, 100, 'left')],
    ])
    const groups = new Map([
      ['outer', { id: 'outer', label: 'VM', bounds: { x: 140, y: 50, width: 120, height: 100 } }],
      [
        'inner',
        {
          id: 'inner',
          label: 'Service',
          parent: 'outer',
          bounds: { x: 170, y: 75, width: 50, height: 50 },
        },
      ],
      [
        'component',
        {
          id: 'component',
          label: 'Component',
          parent: 'inner',
          bounds: { x: 185, y: 85, width: 20, height: 30 },
        },
      ],
    ])
    const nodes = new Map<string, Node>([
      ['inner-node', { ...obstacle('inner-node', 195, 100), parent: 'component' }],
    ])
    const edges = await routeEdges(
      nodes,
      horizontalPorts,
      [{ ...link('source:out', 'target:in'), metadata: { routeMode: 'smooth' } }],
      groups,
    )
    const points = [...edges.values()][0]?.route?.points
    expect(points?.length).toBeGreaterThan(2)
    for (const [index, a] of (points ?? []).entries()) {
      const b = points?.[index + 1]
      if (!b) continue
      expect(
        a.y === b.y
          ? a.y > 50 && a.y < 150 && Math.max(a.x, b.x) > 140 && Math.min(a.x, b.x) < 260
          : a.x > 140 && a.x < 260 && Math.max(a.y, b.y) > 50 && Math.min(a.y, b.y) < 150,
      ).toBe(false)
    }
  })

  test('an outgoing service connection detours around a nested sibling group', async () => {
    const servicePorts = makePorts([
      ['service:out', port('service:out', 'service', 150, 100, 'right')],
      ['target:in', port('target:in', 'target', 500, 250, 'left')],
    ])
    const groups = new Map([
      ['vm', { id: 'vm', label: 'VM', bounds: { x: 100, y: 50, width: 350, height: 350 } }],
      [
        'sibling',
        {
          id: 'sibling',
          label: 'Other service',
          parent: 'vm',
          bounds: { x: 190, y: 110, width: 180, height: 130 },
        },
      ],
    ])
    const nodes = new Map<string, Node>([
      ['service', { ...obstacle('service', 150, 100), parent: 'vm' }],
      ['sibling-node', { ...obstacle('sibling-node', 280, 175), parent: 'sibling' }],
    ])
    const edges = await routeEdges(
      nodes,
      servicePorts,
      [{ ...link('service:out', 'target:in'), metadata: { routeMode: 'smooth' } }],
      groups,
    )
    const points = [...edges.values()][0]?.route?.points
    expect(points?.length).toBeGreaterThan(2)
    for (const [index, a] of (points ?? []).entries()) {
      const b = points?.[index + 1]
      if (!b) continue
      expect(
        a.y === b.y
          ? a.y > 110 && a.y < 240 && Math.max(a.x, b.x) > 190 && Math.min(a.x, b.x) < 370
          : a.x > 190 && a.x < 370 && Math.max(a.y, b.y) > 110 && Math.min(a.y, b.y) < 240,
      ).toBe(false)
    }
  })

  test('routes around an unrelated container after automatic placement', async () => {
    const groups = new Map([
      [
        'other-site',
        {
          id: 'other-site',
          label: 'Other site',
          bounds: { x: 160, y: -20, width: 100, height: 220 },
        },
      ],
    ])
    const avoiding = await routeEdges(NOOP_NODES, ports, [link('source:out', 'target:in')], groups)
    const passing = await routeEdges(
      NOOP_NODES,
      ports,
      [{ ...link('source:out', 'target:in'), metadata: { routePolicy: 'under' } }],
      groups,
    )
    expect([...avoiding.values()][0]?.route?.points?.length).toBeGreaterThan(2)
    expect([...passing.values()][0]?.route).toBeUndefined()
  })

  test('shortens a port stalk when a neighboring group nearly touches the target', async () => {
    const sitePorts = makePorts([
      ['site:wan', port('site:wan', 'site', 523.6, 1695, 'right')],
      ['office:wan', port('office:wan', 'office', 523.6, 1271, 'right')],
      ['gateway:wan', port('gateway:wan', 'gateway', 615.6, 903.2, 'left')],
    ])
    const groups = new Map([
      [
        'source-site',
        {
          id: 'source-site',
          label: 'Consulting',
          bounds: { x: -73.2, y: 1591, width: 660.8, height: 180 },
        },
      ],
      [
        'other-site',
        {
          id: 'other-site',
          label: 'Office',
          bounds: { x: -80.9, y: 1099, width: 668.5, height: 315 },
        },
      ],
      [
        'external',
        {
          id: 'external',
          label: 'External access',
          bounds: { x: -147.65, y: 214, width: 735.25, height: 877 },
        },
      ],
    ])
    const edges = await routeEdges(
      NOOP_NODES,
      sitePorts,
      [link('office:wan', 'gateway:wan'), link('site:wan', 'gateway:wan')],
      groups,
    )
    const [officeEdge, consultingEdge] = [...edges.values()]
    const points = consultingEdge?.route?.points
    expect(points?.length).toBeGreaterThan(2)
    expect(officeEdge?.route?.points?.length).toBeGreaterThan(2)
    expect(officeEdge?.route?.points?.[1]?.x).not.toBe(points?.[1]?.x)
    const office = { left: -80.9, right: 587.6, top: 1099, bottom: 1414 }
    for (const [index, point] of (points ?? []).entries()) {
      const next = points?.[index + 1]
      if (!next) continue
      const crosses =
        point.x === next.x
          ? point.x > office.left &&
            point.x < office.right &&
            Math.max(point.y, next.y) > office.top &&
            Math.min(point.y, next.y) < office.bottom
          : point.y === next.y &&
            point.y > office.top &&
            point.y < office.bottom &&
            Math.max(point.x, next.x) > office.left &&
            Math.min(point.x, next.x) < office.right
      expect(crosses).toBe(false)
    }
  })
})

test('separates long shared corridors even when both endpoints use distinct ports', async () => {
  const ports = makePorts([
    ['s1:p', port('s1:p', 's1', 0, 300, 'right')],
    ['s2:p', port('s2:p', 's2', 0, 340, 'right')],
    ['s3:p', port('s3:p', 's3', 0, 380, 'right')],
    ['t1:p', port('t1:p', 't1', 500, 0, 'left')],
    ['t2:p', port('t2:p', 't2', 500, 80, 'left')],
    ['t3:p', port('t3:p', 't3', 500, 160, 'left')],
  ])
  const edges = await routeEdges(NOOP_NODES, ports, [
    link('s1:p', 't1:p'),
    link('s2:p', 't2:p'),
    link('s3:p', 't3:p'),
  ])
  for (const edge of edges.values()) {
    const source = edge.fromPort.absolutePosition
    const target = edge.toPort.absolutePosition
    const points = [source, { x: 200, y: source.y }, { x: 200, y: target.y }, target]
    edge.route = { kind: 'polyline', points, cornerRadius: 12 }
    edge.points = points
  }

  separateCoincidentDetours(edges, NOOP_NODES, new Map())

  const corridors = [...edges.values()].map((edge) => {
    const points = edge.route?.points
    expect(points?.[0]).toEqual(edge.fromPort.absolutePosition)
    expect(points?.[3]).toEqual(edge.toPort.absolutePosition)
    expect(edge.route?.cornerRadius).toBe(12)
    return points?.[1]?.x
  })
  expect(new Set(corridors).size).toBe(3)
})

test('corridor separation never pushes an outward stalk back through its source card', async () => {
  const entries: Array<[string, ResolvedPort]> = []
  const links: Link[] = []
  for (let index = 0; index < 3; index++) {
    entries.push([
      `service:p${index}`,
      port(`service:p${index}`, 'service', 0, 40 + index * 30, 'left'),
    ])
    entries.push([
      `target${index}:in`,
      port(`target${index}:in`, `target${index}`, 300, 300 + index * 30, 'left'),
    ])
    links.push(link(`service:p${index}`, `target${index}:in`))
  }
  const nodes = new Map<string, Node>([
    [
      'service',
      {
        id: 'service',
        label: 'Service',
        position: { x: 100, y: 80 },
        size: { width: 200, height: 160 },
      },
    ],
  ])
  const edges = await routeEdges(nodes, makePorts(entries), links)
  for (const edge of edges.values()) {
    const source = edge.fromPort.absolutePosition
    const target = edge.toPort.absolutePosition
    const points = [
      source,
      { x: -28, y: source.y },
      { x: -28, y: 250 },
      { x: 270, y: 250 },
      { x: 270, y: target.y },
      target,
    ]
    edge.route = { kind: 'polyline', points, cornerRadius: 12 }
    edge.points = points
  }

  separateCoincidentDetours(edges, nodes, new Map())

  for (const edge of edges.values()) {
    expect(edge.route?.points[1]?.x).toBeLessThan(0)
  }
})

test('separates an internal corridor of a multi-turn detour', async () => {
  const ports = makePorts([
    ['s1:p', port('s1:p', 's1', 0, 300, 'right')],
    ['s2:p', port('s2:p', 's2', 0, 340, 'right')],
    ['t1:p', port('t1:p', 't1', 500, 0, 'left')],
    ['t2:p', port('t2:p', 't2', 500, 100, 'left')],
  ])
  const edges = await routeEdges(NOOP_NODES, ports, [link('s1:p', 't1:p'), link('s2:p', 't2:p')])
  const first = [...edges.values()][0]
  const second = [...edges.values()][1]
  expect(first).toBeDefined()
  expect(second).toBeDefined()
  if (!first || !second) return
  const firstPoints = [
    first.fromPort.absolutePosition,
    { x: 200, y: 300 },
    { x: 200, y: 0 },
    first.toPort.absolutePosition,
  ]
  const secondPoints = [
    second.fromPort.absolutePosition,
    { x: 200, y: 340 },
    { x: 200, y: 180 },
    { x: 320, y: 180 },
    { x: 320, y: 100 },
    second.toPort.absolutePosition,
  ]
  first.route = { kind: 'polyline', points: firstPoints, cornerRadius: 12 }
  first.points = firstPoints
  second.route = { kind: 'polyline', points: secondPoints, cornerRadius: 12 }
  second.points = secondPoints

  separateCoincidentDetours(edges, NOOP_NODES, new Map())

  expect(first.route?.points[1]?.x).not.toBe(second.route?.points[1]?.x)
  expect(second.route?.points).toHaveLength(6)
  expect(second.route?.points[0]).toEqual(second.fromPort.absolutePosition)
  expect(second.route?.points.at(-1)).toEqual(second.toPort.absolutePosition)
  expect(second.route?.cornerRadius).toBe(12)
})

describe('routeEdges — lane offset', () => {
  test('single edge per port has no lateral offset', async () => {
    const ports = makePorts([
      ['a:p1', port('a:p1', 'a', 0, 0, 'bottom')],
      ['b:p1', port('b:p1', 'b', 0, 100, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [link('a:p1', 'b:p1')])
    const [edge] = [...edges.values()]
    expect(edge?.fromLateralOffset).toBeUndefined()
    expect(edge?.toLateralOffset).toBeUndefined()
  })

  test('fan-out of 2 (below bus threshold) gets symmetric lateral offsets', async () => {
    // 2 edges stay below the bus-routing threshold (=3) and fall
    // through to the lane-offset path.
    const ports = makePorts([
      ['hub:p1', port('hub:p1', 'hub', 100, 0, 'bottom')],
      ['c1:p1', port('c1:p1', 'c1', 50, 100, 'top')],
      ['c2:p1', port('c2:p1', 'c2', 150, 100, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [
      link('hub:p1', 'c1:p1'),
      link('hub:p1', 'c2:p1'),
    ])
    const list = [...edges.values()]
    const offsets = list
      .sort((a, b) => a.toPort.absolutePosition.x - b.toPort.absolutePosition.x)
      .map((e) => e.fromLateralOffset)
    expect(offsets).toEqual([-4, 4])
    for (const e of list) {
      expect(e.toLateralOffset).toBeUndefined()
      expect(e.route).toBeUndefined()
    }
  })

  test('lane order follows peer x for top/bottom ports', async () => {
    // 2 edges (under bus threshold). hub at x=100, two children at
    // x=200 (right) and x=0 (left). Lanes should run -4, +4 sorted
    // left-to-right.
    const ports = makePorts([
      ['hub:p1', port('hub:p1', 'hub', 100, 0, 'bottom')],
      ['c1:p1', port('c1:p1', 'c1', 200, 100, 'top')],
      ['c2:p1', port('c2:p1', 'c2', 0, 100, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [
      link('hub:p1', 'c1:p1'),
      link('hub:p1', 'c2:p1'),
    ])
    const get = (id: string) => [...edges.values()].find((e) => e.toPortId === id)
    // c2 is leftmost target → leftmost lane
    expect(get('c2:p1')?.fromLateralOffset).toBe(-4)
    expect(get('c1:p1')?.fromLateralOffset).toBe(4)
  })

  test('shared boundary point keeps one anchor and fans toward upper and lower peers', async () => {
    const nodes = new Map<string, Node>([
      [
        'boundary',
        { id: 'boundary', label: '', metadata: { presentationRole: 'subgraph-boundary-port' } },
      ],
    ])
    const ports = makePorts([
      ['boundary:lan', port('boundary:lan', 'boundary', 100, 200, 'right')],
      ['upper:lan', port('upper:lan', 'upper', 400, 100, 'left')],
      ['lower:lan', port('lower:lan', 'lower', 400, 300, 'left')],
    ])
    const edges = await routeEdges(nodes, ports, [
      link('boundary:lan', 'upper:lan'),
      link('boundary:lan', 'lower:lan'),
    ])
    const upper = edges.get('__link_0')
    const lower = edges.get('__link_1')
    expect(upper).toBeDefined()
    expect(lower).toBeDefined()
    if (!upper || !lower) return
    const path = (edge: typeof upper) =>
      bezierEdgePath(
        { ...edge.fromPort, lateralOffset: edge.fromLateralOffset },
        { ...edge.toPort, lateralOffset: edge.toLateralOffset },
      )
        .replace(/[MC]/g, '')
        .trim()
        .split(/\s+/)
        .map(Number)
    const up = path(upper)
    const down = path(lower)
    expect(up.slice(0, 2)).toEqual([100, 200])
    expect(down.slice(0, 2)).toEqual([100, 200])
    expect(up[3]).toBeLessThan(down[3] ?? 0)
  })

  test('fan-out of 3+ from one node falls through to lateral-offset bezier', async () => {
    // Bus routing is currently disabled — every edge stays as
    // the default port-anchored bezier and the lane-offset pass
    // fans the source side.
    const ports = makePorts([
      ['hub:p1', port('hub:p1', 'hub', 100, 0, 'bottom')],
      ['hub:p2', port('hub:p2', 'hub', 110, 0, 'bottom')],
      ['hub:p3', port('hub:p3', 'hub', 120, 0, 'bottom')],
      ['c1:p', port('c1:p', 'c1', 50, 100, 'top')],
      ['c2:p', port('c2:p', 'c2', 100, 100, 'top')],
      ['c3:p', port('c3:p', 'c3', 150, 100, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [
      link('hub:p1', 'c1:p'),
      link('hub:p2', 'c2:p'),
      link('hub:p3', 'c3:p'),
    ])
    const list = [...edges.values()]
    expect(list.length).toBe(3)
    for (const e of list) {
      expect(e.route).toBeUndefined()
    }
  })

  test('bus rejected when targets straddle different layers (Y spread too large)', async () => {
    // Two targets at y=100, one at y=500. Spread > BUS_MAX_TARGET_Y_SPREAD → no bus.
    const ports = makePorts([
      ['hub:p1', port('hub:p1', 'hub', 100, 0, 'bottom')],
      ['hub:p2', port('hub:p2', 'hub', 110, 0, 'bottom')],
      ['hub:p3', port('hub:p3', 'hub', 120, 0, 'bottom')],
      ['c1:p', port('c1:p', 'c1', 50, 100, 'top')],
      ['c2:p', port('c2:p', 'c2', 100, 100, 'top')],
      ['c3:p', port('c3:p', 'c3', 150, 500, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [
      link('hub:p1', 'c1:p'),
      link('hub:p2', 'c2:p'),
      link('hub:p3', 'c3:p'),
    ])
    for (const e of edges.values()) {
      expect(e.route).toBeUndefined()
    }
  })

  test('fan-in: edges converging on one target port get target-side offsets', async () => {
    const ports = makePorts([
      ['s1:p', port('s1:p', 's1', 50, 0, 'bottom')],
      ['s2:p', port('s2:p', 's2', 100, 0, 'bottom')],
      ['s3:p', port('s3:p', 's3', 150, 0, 'bottom')],
      ['hub:p', port('hub:p', 'hub', 100, 100, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [
      link('s1:p', 'hub:p'),
      link('s2:p', 'hub:p'),
      link('s3:p', 'hub:p'),
    ])
    const list = [...edges.values()].sort(
      (a, b) => a.fromPort.absolutePosition.x - b.fromPort.absolutePosition.x,
    )
    const offsets = list.map((e) => e.toLateralOffset)
    // A top-side port's positive lateral offset points left in screen
    // coordinates; the signed offsets must still fan in source order.
    expect(offsets).toEqual([8, -0, -8])
    // Each source is unique, so no source-side offset.
    for (const e of list) expect(e.fromLateralOffset).toBeUndefined()
  })

  test('group of 10+ edges shrinks stride to stay within the cap', async () => {
    // Default cap is 28px half-width → stride of (28*2)/(N-1) when
    // the natural stride would overflow. For N=10 the natural span
    // is 9 * 8 = 72px (half = 36) which exceeds 28; expect a
    // shrunk stride.
    const N = 10
    const entries: Array<[string, ResolvedPort]> = [
      ['hub:p', port('hub:p', 'hub', 100, 0, 'bottom')],
    ]
    const links: Link[] = []
    for (let i = 0; i < N; i++) {
      const id = `c${i}:p`
      entries.push([id, port(id, `c${i}`, i * 50, 100, 'top')])
      links.push(link('hub:p', id))
    }
    const edges = await routeEdges(NOOP_NODES, new Map(entries), links)
    const list = [...edges.values()]
    const offsets = list
      .filter((e) => e.fromLateralOffset !== undefined)
      .map((e) => e.fromLateralOffset as number)
      .sort((a, b) => a - b)
    // Symmetric around 0: pairwise sum is zero.
    for (let i = 0; i < offsets.length / 2; i++) {
      const lo = offsets[i] ?? 0
      const hi = offsets[offsets.length - 1 - i] ?? 0
      expect(lo + hi).toBeCloseTo(0, 5)
    }
    // Total half-width capped at 28.
    expect(Math.max(...offsets.map(Math.abs))).toBeLessThanOrEqual(28)
  })

  test('two unrelated fan-outs do not interfere', async () => {
    const ports = makePorts([
      ['h1:p', port('h1:p', 'h1', 0, 0, 'bottom')],
      ['h2:p', port('h2:p', 'h2', 200, 0, 'bottom')],
      ['a:p', port('a:p', 'a', -50, 100, 'top')],
      ['b:p', port('b:p', 'b', 50, 100, 'top')],
      ['c:p', port('c:p', 'c', 150, 100, 'top')],
      ['d:p', port('d:p', 'd', 250, 100, 'top')],
    ])
    const edges = await routeEdges(NOOP_NODES, ports, [
      link('h1:p', 'a:p'),
      link('h1:p', 'b:p'),
      link('h2:p', 'c:p'),
      link('h2:p', 'd:p'),
    ])
    const get = (id: string) => [...edges.values()].find((e) => e.id === id || e.toPortId === id)
    expect(get('a:p')?.fromLateralOffset).toBe(-4)
    expect(get('b:p')?.fromLateralOffset).toBe(4)
    expect(get('c:p')?.fromLateralOffset).toBe(-4)
    expect(get('d:p')?.fromLateralOffset).toBe(4)
  })
})
