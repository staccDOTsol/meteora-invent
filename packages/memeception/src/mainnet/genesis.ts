/**
 * MEMECEPTION mainnet-beta GENESIS — spends REAL SOL.
 *
 * Runs the exact cycle verified by the devnet/localnet e2e, but on mainnet:
 *  1. waits for the fresh partner keypair to be funded (no airdrops here)
 *  2. mints ROOT (plain SPL, 6 decimals) — the topmost meme, supply we control
 *  3. launches CHILD_A and CHILD_B under ROOT (DEGEN tier, 20-ROOT threshold)
 *  4. tribe-buys ROOT->children until both bond; cranks migrateDammV2
 *  5. extra buy into A, closes the epoch -> battle, A wins
 *  6. settles: drains B's partner LP, burns B base, redeploys into A
 *
 * Liquidity is denominated in ROOT (which we mint), so real-SOL cost is only
 * rent + fees (~0.35 SOL total). Requires:
 *   RPC_URL=<mainnet rpc>  ALLOW_MAINNET=I_UNDERSTAND_REAL_FUNDS
 *
 * State: mainnet.db + mainnet-report.json (gitignored). Refuses to re-run
 * over an existing populated mainnet.db.
 */
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  MINT_SIZE,
  TOKEN_PROGRAM_ID,
} from '@solana/spl-token';
import BN from 'bn.js';
import fs from 'fs';
import path from 'path';
import { Registry } from '../db';
import { loadEnv, MAINNET_OPT_IN } from '../env';
import { loadOrCreateKeypair } from '../keys';
import { ChainContext } from '../lib/chain';
import { dammSwap, getDammPool, getPartnerPositions } from '../lib/damm';
import { dbcSwap, getDbcPoolByBaseMint, isCurveComplete } from '../lib/dbc';
import { tokenAccountBalance, tokenBalance } from '../lib/token';
import { launchMeme } from '../launch';
import { crankMigrations } from '../migrationCrank';
import { settleBattle } from '../settlement';
import { WarEngine } from '../warEngine';

const PKG_ROOT = path.resolve(__dirname, '..', '..');
const REPORT_PATH = path.join(PKG_ROOT, 'mainnet-report.json');
const THRESHOLD_ROOT_UNITS = 20;
const ROOT_DECIMALS = 6;
const MIN_PARTNER_SOL = 0.4;

const ROOT_NAME = process.env.ROOT_NAME ?? 'Memeception Root';
const ROOT_SYMBOL = process.env.ROOT_SYMBOL ?? 'MROOT';
const CHILD_A_NAME = process.env.CHILD_A_NAME ?? 'Memeception Alpha';
const CHILD_A_SYMBOL = process.env.CHILD_A_SYMBOL ?? 'MEMEA';
const CHILD_B_NAME = process.env.CHILD_B_NAME ?? 'Memeception Bravo';
const CHILD_B_SYMBOL = process.env.CHILD_B_SYMBOL ?? 'MEMEB';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Report {
  network: string;
  partner: string;
  rootMint: string;
  childA: Record<string, string>;
  childB: Record<string, string>;
  battle?: Record<string, unknown>;
  sigs: Record<string, string | string[]>;
  steps: Record<string, boolean | string>;
}

function step(report: Report, name: string, cond: boolean, detail?: string): void {
  report.steps[name] = cond ? true : `FAILED${detail ? `: ${detail}` : ''}`;
  if (!cond) throw new Error(`Step failed: ${name}${detail ? ` (${detail})` : ''}`);
  console.log(`  ✅ ${name}`);
}

/** Block until the partner key holds enough SOL; the human funds it. */
async function waitForFunding(ctx: ChainContext): Promise<void> {
  const target = MIN_PARTNER_SOL * LAMPORTS_PER_SOL;
  const deadline = Date.now() + 15 * 60_000;
  let warned = false;
  for (;;) {
    const balance = await ctx.connection.getBalance(ctx.partner.publicKey);
    if (balance >= target) {
      console.log(`   funded: ${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
      return;
    }
    if (!warned) {
      warned = true;
      console.log(
        `\n   ⏳ send ≥ ${MIN_PARTNER_SOL} SOL to the partner key to proceed:\n` +
          `      ${ctx.partner.publicKey.toBase58()}\n` +
          `   (polling every 5s, current ${(balance / LAMPORTS_PER_SOL).toFixed(4)} SOL)\n`
      );
    }
    if (Date.now() > deadline) {
      throw new Error('Timed out after 15 min waiting for partner funding.');
    }
    await sleep(5_000);
  }
}

async function mintRoot(
  ctx: ChainContext,
  buyer: Keypair
): Promise<{ mint: PublicKey; sig: string }> {
  const mintKeypair = Keypair.generate();
  const rent = await ctx.connection.getMinimumBalanceForRentExemption(MINT_SIZE);
  const buyerAta = getAssociatedTokenAddressSync(mintKeypair.publicKey, buyer.publicKey);
  const supply = new BN(1_000_000).mul(new BN(10).pow(new BN(ROOT_DECIMALS)));

  const tx = new Transaction().add(
    SystemProgram.createAccount({
      fromPubkey: ctx.partner.publicKey,
      newAccountPubkey: mintKeypair.publicKey,
      space: MINT_SIZE,
      lamports: rent,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(
      mintKeypair.publicKey,
      ROOT_DECIMALS,
      ctx.partner.publicKey,
      null
    ),
    createAssociatedTokenAccountIdempotentInstruction(
      ctx.partner.publicKey,
      buyerAta,
      buyer.publicKey,
      mintKeypair.publicKey
    ),
    createMintToInstruction(
      mintKeypair.publicKey,
      buyerAta,
      ctx.partner.publicKey,
      BigInt(supply.toString())
    )
  );
  const sig = await ctx.send(tx, [ctx.partner, mintKeypair], 'mint-root');
  return { mint: mintKeypair.publicKey, sig };
}

async function buyUntilBonded(
  ctx: ChainContext,
  buyer: Keypair,
  childMint: PublicKey
): Promise<string[]> {
  const sigs: string[] = [];
  for (let i = 0; i < 12; i++) {
    const info = await getDbcPoolByBaseMint(ctx, childMint);
    if (!info) throw new Error(`No DBC pool for ${childMint.toBase58()}`);
    if (isCurveComplete(info)) return sigs;

    const remaining = info.config.migrationQuoteThreshold.sub(info.state.quoteReserve);
    const chunk = BN.min(
      remaining.muln(102).divn(100).add(new BN(1)),
      new BN(8).mul(new BN(10).pow(new BN(ROOT_DECIMALS)))
    );
    const sig = await dbcSwap(ctx, {
      baseMint: childMint,
      amountIn: chunk,
      swapBaseForQuote: false,
      owner: buyer,
    });
    sigs.push(sig);
    console.log(
      `  buy ${chunk.toString()} raw ROOT -> ${childMint.toBase58().slice(0, 6)}… (${sig.slice(0, 12)}…)`
    );
    await sleep(1_500);
  }
  const info = await getDbcPoolByBaseMint(ctx, childMint);
  if (!info || !isCurveComplete(info)) {
    throw new Error(`Curve did not complete for ${childMint.toBase58()} after 12 buys`);
  }
  return sigs;
}

async function main(): Promise<void> {
  console.log('— MEMECEPTION mainnet GENESIS (REAL FUNDS) —');
  if (process.env.ALLOW_MAINNET !== MAINNET_OPT_IN) {
    throw new Error(`Set ALLOW_MAINNET=${MAINNET_OPT_IN} to run the mainnet genesis.`);
  }
  const env = loadEnv({
    dbPath: path.join(PKG_ROOT, 'mainnet.db'),
    partnerKeypairPath:
      process.env.PARTNER_KEYPAIR_PATH ?? path.join(PKG_ROOT, '.keys', 'mainnet-partner.json'),
  });
  if (!env.isMainnet) {
    throw new Error(`Genesis expects a mainnet RPC, got ${env.rpcUrl}`);
  }

  const ctx = new ChainContext(env);
  const registry = new Registry(env.dbPath);
  if (registry.allNodes().length > 0) {
    registry.close();
    throw new Error(
      `${env.dbPath} already has nodes — refusing to re-run genesis over live mainnet state.`
    );
  }
  const warEngine = new WarEngine(ctx, registry, env);
  const report: Report = {
    network: env.rpcUrl,
    partner: ctx.partner.publicKey.toBase58(),
    rootMint: '',
    childA: {},
    childB: {},
    sigs: {},
    steps: {},
  };

  try {
    console.log(`1) partner ${ctx.partner.publicKey.toBase58()}`);
    await waitForFunding(ctx);
    const buyer = loadOrCreateKeypair(path.join(PKG_ROOT, '.keys', 'mainnet-buyer.json'));
    const buyerBalance = await ctx.connection.getBalance(buyer.publicKey);
    if (buyerBalance < 0.05 * LAMPORTS_PER_SOL) {
      const transferTx = new Transaction().add(
        SystemProgram.transfer({
          fromPubkey: ctx.partner.publicKey,
          toPubkey: buyer.publicKey,
          lamports: 0.05 * LAMPORTS_PER_SOL,
        })
      );
      report.sigs.fundBuyer = await ctx.send(transferTx, [ctx.partner], 'fund-buyer');
    }
    console.log(`   buyer ${buyer.publicKey.toBase58()}`);

    console.log(`2) minting ROOT "${ROOT_NAME}" (${ROOT_SYMBOL})`);
    const { mint: rootMint, sig: rootSig } = await mintRoot(ctx, buyer);
    report.rootMint = rootMint.toBase58();
    report.sigs.mintRoot = rootSig;
    console.log(`   ROOT ${rootMint.toBase58()}`);

    console.log('3) launching children under ROOT (DEGEN, threshold 20 ROOT)');
    const launchA = await launchMeme(ctx, registry, env, {
      name: CHILD_A_NAME,
      symbol: CHILD_A_SYMBOL,
      parentMint: rootMint.toBase58(),
      riskTier: 'DEGEN',
      migrationQuoteThresholdOverride: THRESHOLD_ROOT_UNITS,
    });
    const launchB = await launchMeme(ctx, registry, env, {
      name: CHILD_B_NAME,
      symbol: CHILD_B_SYMBOL,
      parentMint: rootMint.toBase58(),
      riskTier: 'DEGEN',
      migrationQuoteThresholdOverride: THRESHOLD_ROOT_UNITS,
    });
    const mintA = new PublicKey(launchA.node.mint);
    const mintB = new PublicKey(launchB.node.mint);
    report.childA = {
      mint: launchA.node.mint,
      dbcPool: launchA.node.dbcPool!,
      launchSig: launchA.txSignature,
    };
    report.childB = {
      mint: launchB.node.mint,
      dbcPool: launchB.node.dbcPool!,
      launchSig: launchB.txSignature,
    };
    console.log(`   A ${launchA.node.mint}\n   B ${launchB.node.mint}`);

    const epoch = await warEngine.ensureOpenEpoch();
    console.log(`   epoch #${epoch.id} open`);

    console.log('4) tribe buys ROOT -> children until both bond');
    report.sigs.buysA = await buyUntilBonded(ctx, buyer, mintA);
    report.sigs.buysB = await buyUntilBonded(ctx, buyer, mintB);

    console.log('   cranking migrations (DBC -> DAMM v2)');
    const migrated = await crankMigrations(ctx, registry);
    const migA = migrated.find((m) => m.mint === launchA.node.mint);
    const migB = migrated.find((m) => m.mint === launchB.node.mint);
    step(report, 'both children migrated to DAMM v2', Boolean(migA && migB));
    report.childA.dammV2Pool = migA!.dammV2Pool;
    report.childB.dammV2Pool = migB!.dammV2Pool;
    report.sigs.migrateA = migA!.sigs;
    report.sigs.migrateB = migB!.sigs;
    console.log(`   A DAMM ${migA!.dammV2Pool}\n   B DAMM ${migB!.dammV2Pool}`);

    console.log("5) extra tribe buy into A so A's Δ beats B's");
    const extraBuy = new BN(5).mul(new BN(10).pow(new BN(ROOT_DECIMALS)));
    const buyerRootAta = getAssociatedTokenAddressSync(rootMint, buyer.publicKey);
    const partnerRootAta = getAssociatedTokenAddressSync(rootMint, ctx.partner.publicKey);
    const topUpTx = new Transaction().add(
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.partner.publicKey,
        partnerRootAta,
        ctx.partner.publicKey,
        rootMint
      ),
      createTransferInstruction(
        buyerRootAta,
        partnerRootAta,
        buyer.publicKey,
        BigInt(extraBuy.toString())
      )
    );
    report.sigs.topUpPartnerRoot = await ctx.send(
      topUpTx,
      [ctx.partner, buyer],
      'top-up-partner-root'
    );
    const infoA = await getDammPool(ctx, new PublicKey(migA!.dammV2Pool));
    report.sigs.extraBuyA = await dammSwap(ctx, {
      info: infoA,
      inputMint: rootMint,
      outputMint: mintA,
      amountIn: extraBuy,
      tokenADecimal: 6,
      tokenBDecimal: 6,
    });

    console.log('6) closing epoch -> matchmaking');
    const { battles } = await warEngine.closeCurrentEpoch();
    step(report, 'exactly one battle scheduled', battles.length === 1, `got ${battles.length}`);
    const battle = battles[0]!;
    step(report, 'A wins the epoch', battle.winner === launchA.node.mint);
    report.battle = {
      id: battle.id,
      scoreA: battle.scoreA,
      scoreB: battle.scoreB,
      winner: battle.winner,
    };

    console.log('7) settling battle');
    const poolB = new PublicKey(migB!.dammV2Pool);
    const aQuoteVault = infoA.state.tokenAMint.equals(mintA)
      ? infoA.state.tokenBVault
      : infoA.state.tokenAVault;
    const aQuoteBefore = await tokenAccountBalance(ctx, aQuoteVault);

    const settled = await settleBattle(ctx, registry, battle.id);
    const txRecords = JSON.parse(settled.settlementTxs) as Array<{ step: string; sig?: string }>;
    report.battle = { ...report.battle, status: settled.status, settlementTxs: txRecords };

    const bUnlockedAfter = (await getPartnerPositions(ctx, poolB)).reduce(
      (acc, p) => acc.add(p.state.unlockedLiquidity),
      new BN(0)
    );
    const partnerBBalance = await tokenBalance(ctx, mintB, ctx.partner.publicKey);
    const aQuoteAfter = await tokenAccountBalance(ctx, aQuoteVault);

    step(report, 'battle row settled', settled.status === 'settled');
    step(report, "B's partner unlocked LP fully drained", bUnlockedAfter.isZero());
    step(report, 'drained B base burned', partnerBBalance.isZero());
    step(
      report,
      "A's DAMM quote liquidity strictly increased",
      aQuoteAfter.gt(aQuoteBefore),
      `${aQuoteBefore.toString()} -> ${aQuoteAfter.toString()}`
    );

    const remaining = await ctx.connection.getBalance(ctx.partner.publicKey);
    console.log('\n🏆 MEMECEPTION is LIVE on mainnet-beta');
    console.log(`   partner SOL remaining: ${(remaining / LAMPORTS_PER_SOL).toFixed(4)}`);
  } finally {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    console.log(`report: ${REPORT_PATH}`);
    registry.close();
  }
}

main().catch((error) => {
  console.error('\n❌ mainnet genesis failed:', error);
  process.exit(1);
});
