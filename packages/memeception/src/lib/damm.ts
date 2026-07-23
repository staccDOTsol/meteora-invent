import {
  derivePositionAddress,
  derivePositionNftAccount,
  getPriceFromSqrtPrice,
  getTokenProgram,
  PoolState,
  PositionState,
} from '@meteora-ag/cp-amm-sdk';
import { Keypair, PublicKey } from '@solana/web3.js';
import BN from 'bn.js';
import Decimal from 'decimal.js';
import { ChainContext } from './chain';
import { tokenAccountBalance } from './token';

export interface DammPoolInfo {
  pool: PublicKey;
  state: PoolState;
}

export async function getDammPool(ctx: ChainContext, pool: PublicKey): Promise<DammPoolInfo> {
  const state = await ctx.cpAmm.fetchPoolState(pool);
  return { pool, state };
}

/** Orientation of a node token inside its DAMM v2 pool. */
export interface PoolOrientation {
  baseIsA: boolean;
  baseMint: PublicKey;
  quoteMint: PublicKey;
  baseVault: PublicKey;
  quoteVault: PublicKey;
}

export function orientPool(info: DammPoolInfo, baseMint: PublicKey): PoolOrientation {
  const { state } = info;
  const baseIsA = state.tokenAMint.equals(baseMint);
  if (!baseIsA && !state.tokenBMint.equals(baseMint)) {
    throw new Error(`Mint ${baseMint.toBase58()} not part of pool ${info.pool.toBase58()}`);
  }
  return {
    baseIsA,
    baseMint,
    quoteMint: baseIsA ? state.tokenBMint : state.tokenAMint,
    baseVault: baseIsA ? state.tokenAVault : state.tokenBVault,
    quoteVault: baseIsA ? state.tokenBVault : state.tokenAVault,
  };
}

/** Quote-side reserve of the pool (vault balance), in raw units. */
export async function dammQuoteReserve(
  ctx: ChainContext,
  info: DammPoolInfo,
  baseMint: PublicKey
): Promise<BN> {
  const orientation = orientPool(info, baseMint);
  return tokenAccountBalance(ctx, orientation.quoteVault);
}

/** Spot price of `baseMint` in quote UI units. */
export function dammSpotPrice(
  info: DammPoolInfo,
  baseMint: PublicKey,
  baseDecimals: number,
  quoteDecimals: number
): Decimal {
  const orientation = orientPool(info, baseMint);
  if (orientation.baseIsA) {
    return getPriceFromSqrtPrice(info.state.sqrtPrice, baseDecimals, quoteDecimals);
  }
  const priceAInB = getPriceFromSqrtPrice(info.state.sqrtPrice, quoteDecimals, baseDecimals);
  return priceAInB.isZero() ? new Decimal(0) : new Decimal(1).div(priceAInB);
}

export interface PartnerPosition {
  position: PublicKey;
  positionNftAccount: PublicKey;
  state: PositionState;
}

export async function getPartnerPositions(
  ctx: ChainContext,
  pool: PublicKey
): Promise<PartnerPosition[]> {
  const positions = await ctx.cpAmm.getUserPositionByPool(pool, ctx.partner.publicKey);
  return positions.map((p) => ({
    position: p.position,
    positionNftAccount: p.positionNftAccount,
    state: p.positionState,
  }));
}

/**
 * Remove the partner's *unlocked* liquidity from a position (the war chest).
 * Permanently locked liquidity stays in the pool forever.
 */
export async function removeUnlockedLiquidity(
  ctx: ChainContext,
  info: DammPoolInfo,
  position: PartnerPosition
): Promise<string | null> {
  if (position.state.unlockedLiquidity.isZero()) return null;
  const { state } = info;
  const currentSlot = await ctx.connection.getSlot();
  const currentTime = await ctx.connection.getBlockTime(currentSlot);
  const currentPoint = state.activationType === 0 ? new BN(currentSlot) : new BN(currentTime ?? 0);

  const tx = await ctx.cpAmm.removeLiquidity({
    owner: ctx.partner.publicKey,
    position: position.position,
    pool: info.pool,
    positionNftAccount: position.positionNftAccount,
    liquidityDelta: position.state.unlockedLiquidity,
    tokenAAmountThreshold: new BN(0),
    tokenBAmountThreshold: new BN(0),
    tokenAMint: state.tokenAMint,
    tokenBMint: state.tokenBMint,
    tokenAVault: state.tokenAVault,
    tokenBVault: state.tokenBVault,
    tokenAProgram: getTokenProgram(state.tokenAFlag),
    tokenBProgram: getTokenProgram(state.tokenBFlag),
    vestings: [],
    currentPoint,
  });
  return ctx.send(tx, [ctx.partner], 'damm-remove-unlocked-liquidity');
}

export interface DammSwapParams {
  info: DammPoolInfo;
  inputMint: PublicKey;
  outputMint: PublicKey;
  amountIn: BN;
  tokenADecimal: number;
  tokenBDecimal: number;
}

/** Swap on a migrated DAMM v2 pool. */
export async function dammSwap(ctx: ChainContext, params: DammSwapParams): Promise<string> {
  const { state } = params.info;
  const currentSlot = await ctx.connection.getSlot();
  const currentTime = (await ctx.connection.getBlockTime(currentSlot)) ?? 0;

  const quote = ctx.cpAmm.getQuote({
    inAmount: params.amountIn,
    inputTokenMint: params.inputMint,
    slippage: 1,
    poolState: state,
    currentTime,
    currentSlot,
    tokenADecimal: params.tokenADecimal,
    tokenBDecimal: params.tokenBDecimal,
  });

  const tx = await ctx.cpAmm.swap({
    payer: ctx.partner.publicKey,
    pool: params.info.pool,
    inputTokenMint: params.inputMint,
    outputTokenMint: params.outputMint,
    amountIn: params.amountIn,
    minimumAmountOut: quote.minSwapOutAmount,
    tokenAMint: state.tokenAMint,
    tokenBMint: state.tokenBMint,
    tokenAVault: state.tokenAVault,
    tokenBVault: state.tokenBVault,
    tokenAProgram: getTokenProgram(state.tokenAFlag),
    tokenBProgram: getTokenProgram(state.tokenBFlag),
    referralTokenAccount: null,
  });
  return ctx.send(tx, [ctx.partner], 'damm-swap');
}

export interface AddLockedLiquidityResult {
  position: PublicKey;
  addSig: string;
  lockSig: string;
}

/**
 * Deposit (maxA, maxB) into a brand new partner position and permanently lock
 * it — the spoils of war become locked liquidity for the winning tribe.
 */
export async function addPermanentlyLockedLiquidity(
  ctx: ChainContext,
  info: DammPoolInfo,
  maxAmountTokenA: BN,
  maxAmountTokenB: BN
): Promise<AddLockedLiquidityResult | null> {
  const { state } = info;
  const liquidityDelta = ctx.cpAmm.getLiquidityDelta({
    maxAmountTokenA,
    maxAmountTokenB,
    sqrtPrice: state.sqrtPrice,
    sqrtMinPrice: state.sqrtMinPrice,
    sqrtMaxPrice: state.sqrtMaxPrice,
    collectFeeMode: state.collectFeeMode,
    tokenAAmount: state.tokenAAmount,
    tokenBAmount: state.tokenBAmount,
    liquidity: state.liquidity,
  });
  if (liquidityDelta.isZero()) return null;

  const positionNft = Keypair.generate();
  const addTx = await ctx.cpAmm.createPositionAndAddLiquidity({
    owner: ctx.partner.publicKey,
    pool: info.pool,
    positionNft: positionNft.publicKey,
    liquidityDelta,
    maxAmountTokenA,
    maxAmountTokenB,
    tokenAAmountThreshold: maxAmountTokenA,
    tokenBAmountThreshold: maxAmountTokenB,
    tokenAMint: state.tokenAMint,
    tokenBMint: state.tokenBMint,
    tokenAProgram: getTokenProgram(state.tokenAFlag),
    tokenBProgram: getTokenProgram(state.tokenBFlag),
  });
  const addSig = await ctx.send(addTx, [ctx.partner, positionNft], 'damm-add-liquidity');

  const position = derivePositionAddress(positionNft.publicKey);
  const positionNftAccount = derivePositionNftAccount(positionNft.publicKey);
  const positionState = await ctx.cpAmm.fetchPositionState(position);

  const lockTx = await ctx.cpAmm.permanentLockPosition({
    owner: ctx.partner.publicKey,
    position,
    positionNftAccount,
    pool: info.pool,
    unlockedLiquidity: positionState.unlockedLiquidity,
  });
  const lockSig = await ctx.send(lockTx, [ctx.partner], 'damm-permanent-lock');

  return { position, addSig, lockSig };
}
