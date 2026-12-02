import type { Arc, Network } from '../graph/network';
import type { Observation } from '../field/observations';
import type { Position } from '../locate/project';
import { passability, type Block, type Profile } from '../rules/passability';

export type Leg = {
  arc: Arc;
  metres: number;
  climb: number;
  fromFraction: number;
  toFraction: number;
};
export type BlockedArc = { arc: Arc; reasons: Block[] };
export type Route = {
  kind: 'route';
  regionId: string;
  revision: number;
  origin: Position;
  destination: string;
  profile: Profile;
  evaluatedAt: number;
  legs: Leg[];
  metres: number;
  climb: number;
};
export type NoRoute = {
  kind: 'unavailable';
  cause: 'location' | 'blocked-position' | 'disconnected';
  blocked: BlockedArc[];
};
export type RouteResult = Route | NoRoute;
export type Request = {
  regionId: string;
  revision: number;
  origin: Position;
  destination: string;
  profile: Profile;
  observations: readonly Observation[];
  at: number;
  climbBudget: number;
};

type Label = { node: string; metres: number; climb: number; previous?: Label; leg?: Leg };

const climbTolerance = 1e-9;

function climbOn(arc: Arc, metres: number): number {
  return arc.slope > 0 ? (arc.slope * metres) / 100 : 0;
}

function legFor(arc: Arc, from: number): Leg {
  const to = arc.direction === 'forward' ? 1 : 0;
  const metres = Math.abs(to - from) * arc.edge.metres;
  return { arc, fromFraction: from, toFraction: to, metres, climb: climbOn(arc, metres) };
}

export function plan(network: Network, request: Request): RouteResult {
  const { origin, destination, profile, at } = request;
  const budget = Math.max(0, request.climbBudget);
  const observations = request.observations.filter(row =>
    row.regionId === request.regionId && row.revision === request.revision);
  const blocked = new Map<string, BlockedArc>();
  const starts: Label[] = [];

  function canTravel(arc: Arc): boolean {
    const reasons = passability(arc, profile, observations, at);
    if (reasons.length > 0) blocked.set(arc.edge.id + '/' + arc.direction, { arc, reasons });
    return reasons.length === 0;
  }

  if (origin.kind === 'lost' || !network.places.has(destination)) {
    return { kind: 'unavailable', cause: 'location', blocked: [] };
  }
  if (origin.kind === 'place' && network.places.has(origin.placeId)) {
    starts.push({ node: origin.placeId, metres: 0, climb: 0 });
  }
  if (origin.kind === 'segment') {
    const edge = network.segments.get(origin.edgeId);
    if (edge && Number.isFinite(origin.fraction) && origin.fraction > 0 && origin.fraction < 1) {
      for (const arc of network.arcs(edge)) {
        if (!canTravel(arc)) continue;
        const leg = legFor(arc, origin.fraction);
        starts.push({ node: arc.to, metres: leg.metres, climb: leg.climb, leg });
      }
    }
  }
  if (starts.length === 0) {
    return { kind: 'unavailable', cause: blocked.size ? 'blocked-position' : 'location',
      blocked: [...blocked.values()] };
  }

  // Each junction keeps every non-dominated (metres, climb) prefix: a longer
  // prefix that has spent less of the climb allowance can still finish the
  // trip, so only labels dominated on both axes are discarded.
  const settled = new Map<string, Label[]>();
  const pending: Label[] = [];

  function dominated(node: string, metres: number, climb: number): boolean {
    for (const other of pending) {
      if (other.node === node && other.metres <= metres && other.climb <= climb) return true;
    }
    for (const other of settled.get(node) ?? []) {
      if (other.metres <= metres && other.climb <= climb) return true;
    }
    return false;
  }

  function offer(label: Label): void {
    if (label.climb > budget + climbTolerance) return;
    if (dominated(label.node, label.metres, label.climb)) return;
    for (let i = pending.length - 1; i >= 0; i--) {
      const other = pending[i]!;
      if (other.node === label.node && label.metres <= other.metres && label.climb <= other.climb &&
          (label.metres < other.metres || label.climb < other.climb)) pending.splice(i, 1);
    }
    pending.push(label);
  }

  for (const label of starts) offer(label);

  while (pending.length > 0) {
    let best = 0;
    for (let i = 1; i < pending.length; i++) {
      const candidate = pending[i]!;
      const current = pending[best]!;
      if (candidate.metres < current.metres ||
          (candidate.metres === current.metres &&
           (candidate.climb < current.climb ||
            (candidate.climb === current.climb && candidate.node < current.node)))) {
        best = i;
      }
    }
    const [current] = pending.splice(best, 1);
    if (!current) break;
    if (current.node === destination) {
      const legs: Leg[] = [];
      for (let cursor: Label | undefined = current; cursor?.leg; cursor = cursor.previous) legs.push(cursor.leg);
      return { kind: 'route', regionId: request.regionId, revision: request.revision, origin,
        destination, profile, evaluatedAt: at, legs: legs.reverse(), metres: current.metres,
        climb: current.climb };
    }

    const labels = settled.get(current.node) ?? [];
    labels.push(current);
    settled.set(current.node, labels);
    for (const arc of network.outgoing(current.node)) {
      if (!canTravel(arc)) continue;
      const leg = legFor(arc, arc.direction === 'forward' ? 0 : 1);
      offer({ node: arc.to, metres: current.metres + leg.metres, climb: current.climb + leg.climb,
        previous: current, leg });
    }
  }
  return { kind: 'unavailable', cause: 'disconnected', blocked: [...blocked.values()] };
}
