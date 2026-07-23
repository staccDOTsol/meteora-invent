import {
  ActivationType,
  BaseFeeMode,
  buildCurve,
  CollectFeeMode,
  DAMM_V2_MIGRATION_FEE_ADDRESS,
  deriveDammV2PoolAddress,
  deriveDbcPoolAddress,
  deriveDbcPoolAuthority,
  getPriceFromSqrtPrice,
  MigrationFeeOption,
  MigrationOption,
  PoolConfig,
  swapQuotePartialFill,
  TokenDecimal,
  TokenType,
  TokenUpdateAuthorityOption,
  VirtualPool,
} from '@meteora-ag/dynamic-bonding-curve-sdk';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { RiskTier } from '../types';
import { ChainContext } from './chain';

/**
 * Risk tiers control the post-migration LP split. The partner's *unlocked*
 * share is the tribal war chest that can be drained when the tribe loses.
 */
export const RISK_TIER_LIQUIDITY: Record<
  RiskTier,
  {
    partnerLiquidityPercentage: number;
    partnerPermanentLockedLiquidityPercentage: number;
    creatorLiquidityPercentage: number;
    creatorPermanentLockedLiquidityPercentage: number;
  }
> = {
  DEGEN: {
    partnerLiquidityPercentage: 50,
    partnerPermanentLockedLiquidityPercentage: 5,
    creatorLiquidityPercentage: 40,
    creatorPermanentLockedLiquidityPercentage: 5,
  },
  TURTLE: {
    partnerLiquidityPercentage: 20,
    partnerPermanentLockedLiquidityPercentage: 35,
    creatorLiquidityPercentage: 40,
    creatorPermanentLockedLiquidityPercentage: 5,
  },
};

export interface CreateDbcConfigParams {
  quoteMint: PublicKey;
  quoteDecimals: number;
  riskTier: RiskTier;
  /** Migration threshold in quote UI units (denominated in the PARENT meme). */
  migrationQuoteThreshold: number;
}

/** Create one DBC partner config for a (parent quote mint, risk tier) pair. */
export async function createDbcConfig(
  ctx: ChainContext,
  params: CreateDbcConfigParams
): Promise<{ configKey: PublicKey; sig: string }> {
  const curveConfig = buildCurve({
    percentageSupplyOnMigration: 20,
    migrationQuoteThreshold: params.migrationQuoteThreshold,
    token: {
      tokenType: TokenType.SPL,
      tokenBaseDecimal: TokenDecimal.SIX,
      tokenQuoteDecimal: params.quoteDecimals as TokenDecimal,
      tokenUpdateAuthority: TokenUpdateAuthorityOption.Immutable,
      totalTokenSupply: 1_000_000_000,
      leftover: 0,
    },
    fee: {
      baseFeeParams: {
        baseFeeMode: BaseFeeMode.FeeSchedulerLinear,
        feeSchedulerParam: {
          startingFeeBps: 100,
          endingFeeBps: 100,
          numberOfPeriod: 0,
          totalDuration: 0,
        },
      },
      dynamicFeeEnabled: true,
      // Fees accrue in the quote token, i.e. the parent meme.
      collectFeeMode: CollectFeeMode.QuoteToken,
      creatorTradingFeePercentage: 50,
      poolCreationFee: 0,
      enableFirstSwapWithMinFee: false,
    },
    migration: {
      migrationOption: MigrationOption.MET_DAMM_V2,
      migrationFeeOption: MigrationFeeOption.FixedBps25,
      migrationFee: { feePercentage: 0, creatorFeePercentage: 0 },
    },
    liquidityDistribution: RISK_TIER_LIQUIDITY[params.riskTier],
    lockedVesting: {
      totalLockedVestingAmount: 0,
      numberOfVestingPeriod: 0,
      cliffUnlockAmount: 0,
      totalVestingDuration: 0,
      cliffDurationFromMigrationTime: 0,
    },
    activationType: ActivationType.Timestamp,
  });

  const configKeypair = Keypair.generate();
  const tx = await ctx.dbc.partner.createConfig({
    config: configKeypair.publicKey,
    quoteMint: params.quoteMint,
    feeClaimer: ctx.partner.publicKey,
    leftoverReceiver: ctx.partner.publicKey,
    payer: ctx.partner.publicKey,
    ...curveConfig,
  });
  const sig = await ctx.send(tx, [ctx.partner, configKeypair], 'dbc-create-config');
  return { configKey: configKeypair.publicKey, sig };
}

/** Base token decimals for all launched memes. */
export const BASE_TOKEN_DECIMALS = 6;

export interface CreateDbcPoolParams {
  configKey: PublicKey;
  quoteMint: PublicKey;
  name: string;
  symbol: string;
  uri: string;
}

/** Launch a new meme on the bonding curve. Returns the new base mint + pool. */
export async function createDbcPool(
  ctx: ChainContext,
  params: CreateDbcPoolParams
): Promise<{ baseMint: PublicKey; dbcPool: PublicKey; sig: string }> {
  const baseMintKeypair = Keypair.generate();
  const tx = await ctx.dbc.pool.createPool({
    baseMint: baseMintKeypair.publicKey,
    config: params.configKey,
    name: params.name,
    symbol: params.symbol,
    uri: params.uri,
    payer: ctx.partner.publicKey,
    poolCreator: ctx.partner.publicKey,
  });
  const sig = await ctx.send(tx, [ctx.partner, baseMintKeypair], 'dbc-create-pool');
  const dbcPool = deriveDbcPoolAddress(
    params.quoteMint,
    baseMintKeypair.publicKey,
    params.configKey
  );
  return { baseMint: baseMintKeypair.publicKey, dbcPool, sig };
}

export interface DbcPoolInfo {
  pool: PublicKey;
  state: VirtualPool;
  config: PoolConfig;
}

export async function getDbcPoolByBaseMint(
  ctx: ChainContext,
  baseMint: PublicKey
): Promise<DbcPoolInfo | null> {
  const poolState = await ctx.dbc.state.getPoolByBaseMint(baseMint);
  if (!poolState) return null;
  const config = await ctx.dbc.state.getPoolConfig(poolState.account.config);
  return { pool: poolState.publicKey, state: poolState.account, config };
}

/** Spot price of the pool's base token expressed in quote UI units. */
export function dbcSpotPrice(
  info: DbcPoolInfo,
  baseDecimals: number,
  quoteDecimals: number
): Decimal {
  return getPriceFromSqrtPrice(
    info.state.sqrtPrice,
    baseDecimals as TokenDecimal,
    quoteDecimals as TokenDecimal
  );
}

export interface DbcSwapParams {
  baseMint: PublicKey;
  /** Raw amount of the input token (quote when buying, base when selling). */
  amountIn: BN;
  swapBaseForQuote: boolean;
  owner: Keypair;
}

/** Swap on the bonding curve (quote→base = tribe buy). */
export async function dbcSwap(ctx: ChainContext, params: DbcSwapParams): Promise<string> {
  const info = await getDbcPoolByBaseMint(ctx, params.baseMint);
  if (!info) throw new Error(`DBC pool not found for base mint ${params.baseMint.toBase58()}`);

  const currentPoint = await currentActivationPoint(ctx, info.config.activationType);
  let amountIn = params.amountIn;
  let minimumAmountOut: BN;
  try {
    const quote = ctx.dbc.pool.swapQuote({
      virtualPool: info.state,
      config: info.config,
      swapBaseForQuote: params.swapBaseForQuote,
      amountIn,
      slippageBps: 100,
      hasReferral: false,
      eligibleForFirstSwapWithMinFee: false,
      currentPoint,
    });
    minimumAmountOut = quote.minimumAmountOut;
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('Insufficient Liquidity')) throw error;
    // The requested amount overshoots the remaining curve capacity (final buy
    // before migration): clamp to a partial fill of what the curve can absorb.
    const partial = swapQuotePartialFill(
      info.state,
      info.config,
      params.swapBaseForQuote,
      amountIn,
      100,
      false,
      currentPoint,
      false
    );
    amountIn = partial.includedFeeInputAmount;
    minimumAmountOut = partial.minimumAmountOut ?? partial.outputAmount;
  }

  const tx = await ctx.dbc.pool.swap({
    amountIn,
    minimumAmountOut,
    owner: params.owner.publicKey,
    pool: info.pool,
    swapBaseForQuote: params.swapBaseForQuote,
    referralTokenAccount: null,
  });
  return ctx.send(tx, [params.owner], 'dbc-swap');
}

export async function currentActivationPoint(
  ctx: ChainContext,
  activationType: number
): Promise<BN> {
  const slot = await ctx.connection.getSlot();
  if (activationType === 0) return new BN(slot);
  const ts = await ctx.connection.getBlockTime(slot);
  if (ts === null) throw new Error('Failed to fetch block time');
  return new BN(ts);
}

export interface MigrationResult {
  dammV2Pool: PublicKey;
  sigs: string[];
}

/**
 * Permissionless migration crank: once the curve is complete, migrate the
 * DBC pool into a DAMM v2 pool.
 */
export async function migrateDbcPoolToDammV2(
  ctx: ChainContext,
  baseMint: PublicKey
): Promise<MigrationResult> {
  const info = await getDbcPoolByBaseMint(ctx, baseMint);
  if (!info) throw new Error(`DBC pool not found for base mint ${baseMint.toBase58()}`);

  const dammConfig = DAMM_V2_MIGRATION_FEE_ADDRESS[info.config.migrationFeeOption];
  if (!dammConfig) {
    throw new Error(`No DAMM v2 migration config for fee option ${info.config.migrationFeeOption}`);
  }
  const dammV2Pool = deriveDammV2PoolAddress(dammConfig, baseMint, info.config.quoteMint);
  const sigs: string[] = [];

  if (info.state.isMigrated === 0) {
    if (info.state.quoteReserve.lt(info.config.migrationQuoteThreshold)) {
      throw new Error(
        `Curve not complete: quoteReserve ${info.state.quoteReserve.toString()} < threshold ${info.config.migrationQuoteThreshold.toString()}`
      );
    }
    // The DBC pool authority PDA fronts rent for the new DAMM v2 accounts.
    // On a fresh local fork it holds 0 lamports (on devnet/mainnet it is
    // continuously topped up by protocol fees) — top it up if needed.
    const poolAuthority = deriveDbcPoolAuthority();
    const authorityBalance = await ctx.connection.getBalance(poolAuthority);
    const minAuthorityLamports = 0.05 * LAMPORTS_PER_SOL;
    if (authorityBalance < minAuthorityLamports) {
      const topUp = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: ctx.partner.publicKey,
          toPubkey: poolAuthority,
          lamports: Math.ceil(minAuthorityLamports - authorityBalance),
        })
      );
      sigs.push(await ctx.send(topUp, [ctx.partner], 'fund-dbc-pool-authority'));
    }
    const { transaction, firstPositionNftKeypair, secondPositionNftKeypair } =
      await ctx.dbc.migration.migrateToDammV2({
        payer: ctx.partner.publicKey,
        virtualPool: info.pool,
        dammConfig,
      });
    sigs.push(
      await ctx.send(
        transaction,
        [ctx.partner, firstPositionNftKeypair, secondPositionNftKeypair],
        'dbc-migrate-damm-v2'
      )
    );
  }
  return { dammV2Pool, sigs };
}

/** True when the pool has bonded (reserve reached threshold) or already migrated. */
export function isCurveComplete(info: DbcPoolInfo): boolean {
  return (
    info.state.isMigrated !== 0 || info.state.quoteReserve.gte(info.config.migrationQuoteThreshold)
  );
}
