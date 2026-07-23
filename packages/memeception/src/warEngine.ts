import Decimal from 'decimal.js';
import { Registry } from './db';
import { Env } from './env';
import { ChainContext } from './lib/chain';
import { LivePoolProvider } from './liveProvider';
import { scoreDenom, subtreeScore } from './scorekeeper';
import { BattleRow, EpochRow, NodeRow } from './types';

/**
 * War engine: epochs, boundary snapshots, and sibling-only matchmaking.
 */

export interface BattleCandidate {
  mint: string;
  /** Grouping key: parent mint, or the shared quote mint for root nodes. */
  parentKey: string;
  delta: number;
}

export interface MatchmakeResult {
  parentKey: string;
  nodeA: string;
  nodeB: string;
  scoreA: number;
  scoreB: number;
  winner: string;
}

/**
 * Pure matchmaking: per parent with >= 2 children, the top-2 children by
 * delta(subtree score) fight; the higher delta wins. Ties go to nodeA
 * (deterministic: first in sorted order).
 */
export function matchmake(candidates: BattleCandidate[]): MatchmakeResult[] {
  const byParent = new Map<string, BattleCandidate[]>();
  for (const candidate of candidates) {
    const group = byParent.get(candidate.parentKey) ?? [];
    group.push(candidate);
    byParent.set(candidate.parentKey, group);
  }

  const results: MatchmakeResult[] = [];
  for (const [parentKey, group] of byParent) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => b.delta - a.delta || a.mint.localeCompare(b.mint));
    const a = sorted[0]!;
    const b = sorted[1]!;
    results.push({
      parentKey,
      nodeA: a.mint,
      nodeB: b.mint,
      scoreA: a.delta,
      scoreB: b.delta,
      winner: a.delta >= b.delta ? a.mint : b.mint,
    });
  }
  return results.sort((x, y) => x.parentKey.localeCompare(y.parentKey));
}

export class WarEngine {
  constructor(
    private readonly ctx: ChainContext,
    private readonly registry: Registry,
    private readonly env: Env
  ) {}

  /** Open an epoch if none is open, snapshotting all nodes as the baseline. */
  async ensureOpenEpoch(): Promise<EpochRow> {
    const current = this.registry.currentEpoch();
    if (current) return current;
    const now = Math.floor(Date.now() / 1000);
    const epoch = this.registry.openEpoch(now, now + this.env.epochSeconds);
    await this.snapshotAll(epoch.id);
    return epoch;
  }

  /** Snapshot every node's subtree score (denominated in its parent meme). */
  async snapshotAll(epochId: number): Promise<void> {
    const provider = new LivePoolProvider(this.ctx, this.registry);
    for (const node of this.registry.allNodes()) {
      const denom = scoreDenom(node);
      const score = await subtreeScore(this.registry, provider, node.mint, denom);
      const snapshot = await provider.getSnapshot(node);
      this.registry.upsertSnapshot({
        epochId,
        mint: node.mint,
        quoteReserve: snapshot?.quoteReserveRaw ?? '0',
        score: score.toNumber(),
        takenAt: Math.floor(Date.now() / 1000),
      });
    }
  }

  /**
   * Close the current epoch: compute end-of-epoch scores, run matchmaking on
   * per-node deltas since the epoch-start snapshot, persist battles, and open
   * the next epoch.
   */
  async closeCurrentEpoch(): Promise<{ epoch: EpochRow; battles: BattleRow[] }> {
    const epoch = this.registry.currentEpoch();
    if (!epoch) throw new Error('No open epoch to close');

    const provider = new LivePoolProvider(this.ctx, this.registry);
    const candidates: BattleCandidate[] = [];
    const endScores = new Map<string, number>();

    for (const node of this.registry.allNodes()) {
      const denom = scoreDenom(node);
      const end = await subtreeScore(this.registry, provider, node.mint, denom);
      endScores.set(node.mint, end.toNumber());
      const start = this.registry.getSnapshot(epoch.id, node.mint)?.score ?? 0;
      candidates.push({
        mint: node.mint,
        parentKey: battleParentKey(node),
        delta: new Decimal(end).sub(start).toNumber(),
      });
    }

    const battles: BattleRow[] = [];
    for (const match of matchmake(candidates)) {
      battles.push(
        this.registry.insertBattle({
          epochId: epoch.id,
          parentMint: match.parentKey,
          nodeA: match.nodeA,
          nodeB: match.nodeB,
          scoreA: match.scoreA,
          scoreB: match.scoreB,
          winner: match.winner,
        })
      );
    }

    // Persist end-of-epoch state on the next epoch's baseline.
    this.registry.closeEpoch(epoch.id);
    const now = Math.floor(Date.now() / 1000);
    const next = this.registry.openEpoch(now, now + this.env.epochSeconds);
    for (const node of this.registry.allNodes()) {
      const snapshot = await provider.getSnapshot(node);
      this.registry.upsertSnapshot({
        epochId: next.id,
        mint: node.mint,
        quoteReserve: snapshot?.quoteReserveRaw ?? '0',
        score: endScores.get(node.mint) ?? 0,
        takenAt: now,
      });
    }

    return { epoch: this.registry.getEpoch(epoch.id)!, battles };
  }
}

export function battleParentKey(node: NodeRow): string {
  return node.parentMint ?? `root:${node.quoteMint ?? node.mint}`;
}
