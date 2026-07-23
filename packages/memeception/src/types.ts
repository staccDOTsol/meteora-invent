import BN from 'bn.js';

export type RiskTier = 'DEGEN' | 'TURTLE';

export interface NodeRow {
  mint: string;
  name: string;
  symbol: string;
  uri: string | null;
  /** Registry parent node mint; NULL for tree roots. */
  parentMint: string | null;
  /** Actual quote mint of the node's DBC pool (parent meme, or wSOL for roots). NULL for external roots. */
  quoteMint: string | null;
  configKey: string | null;
  dbcPool: string | null;
  dammV2Pool: string | null;
  depth: number;
  riskTier: RiskTier | null;
  decimals: number;
  createdAt: number;
}

export interface ConfigRow {
  quoteMint: string;
  riskTier: RiskTier;
  configKey: string;
  migrationQuoteThreshold: string;
  createdAt: number;
}

export type EpochStatus = 'open' | 'closed';

export interface EpochRow {
  id: number;
  startTs: number;
  endTs: number;
  status: EpochStatus;
}

export type BattleStatus = 'pending' | 'settling' | 'settled' | 'failed';

export interface BattleRow {
  id: number;
  epochId: number;
  parentMint: string;
  nodeA: string;
  nodeB: string;
  scoreA: number;
  scoreB: number;
  winner: string | null;
  status: BattleStatus;
  settlementTxs: string;
  createdAt: number;
}

export interface SnapshotRow {
  epochId: number;
  mint: string;
  /** Own-pool quote reserve, raw base units of the quote mint. */
  quoteReserve: string;
  /** Subtree score denominated in the node's parent mint (UI units). */
  score: number;
  takenAt: number;
}

export interface PendingLpRow {
  id: number;
  battleId: number;
  winnerMint: string;
  baseAmount: string;
  quoteAmount: string;
  status: 'pending' | 'done';
  createdAt: number;
}

export interface SettlementTxRecord {
  step: string;
  sig?: string;
  detail?: string;
}

export interface LaunchRequest {
  name: string;
  symbol: string;
  uri?: string;
  parentMint?: string;
  riskTier: RiskTier;
  /** Optional explicit migration threshold in quote UI units (used on devnet/e2e). */
  migrationQuoteThresholdOverride?: number;
}

export const bnToString = (bn: BN): string => bn.toString();
