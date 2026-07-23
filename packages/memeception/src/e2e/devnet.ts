/**
 * MEMECEPTION end-to-end verification on DEVNET.
 *
 * Scenario:
 *  1. generate/airdrop a fresh partner keypair (never touches existing keys)
 *  2. mint ROOT (plain SPL, 6 decimals) — the topmost meme
 *  3. launch CHILD_A and CHILD_B under ROOT (DEGEN tier, tiny threshold)
 *  4. tribe buys ROOT->children until BOTH bond; crank migrateDammV2 for both
 *  5. extra tribe buys push A's subtree delta above B's; close the epoch ->
 *     battle A-vs-B with A the winner
 *  6. settle: assert B's partner unlocked LP drained, B base burned, A's DAMM
 *     quote liquidity strictly increased, battle row settled with tx sigs
 *
 * Refuses to run against mainnet. Writes e2e-report.json (gitignored).
 */
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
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
import { loadEnv } from '../env';
import { loadOrCreateKeypair } from '../keys';
import { ChainContext } from '../lib/chain';
import { getPartnerPositions } from '../lib/damm';
import { dbcSwap, getDbcPoolByBaseMint, isCurveComplete } from '../lib/dbc';
import { tokenAccountBalance, tokenBalance } from '../lib/token';
import { launchMeme } from '../launch';
import { crankMigrations } from '../migrationCrank';
import { settleBattle } from '../settlement';
import { WarEngine } from '../warEngine';

const PKG_ROOT = path.resolve(__dirname, '..', '..');
const REPORT_PATH = path.join(PKG_ROOT, 'e2e-report.json');
const THRESHOLD_ROOT_UNITS = 20; // migration threshold: 20 ROOT
const ROOT_DECIMALS = 6;

interface Report {
  network: string;
  partner: string;
  rootMint: string;
  childA: Record<string, string>;
  childB: Record<string, string>;
  battle?: Record<string, unknown>;
  sigs: Record<string, string | string[]>;
  assertions: Record<string, boolean | string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assertStep(report: Report, name: string, cond: boolean, detail?: string): void {
  report.assertions[name] = cond ? true : `FAILED${detail ? `: ${detail}` : ''}`;
  if (!cond) throw new Error(`Assertion failed: ${name}${detail ? ` (${detail})` : ''}`);
  console.log(`  ✅ ${name}`);
}

async function airdropWithRetries(ctx: ChainContext, to: PublicKey, sol: number): Promise<void> {
  const target = sol * LAMPORTS_PER_SOL;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const balance = await ctx.connection.getBalance(to);
    if (balance >= target) return;
    try {
      const sig = await ctx.connection.requestAirdrop(to, target - balance);
      const latest = await ctx.connection.getLatestBlockhash();
      await ctx.connection.confirmTransaction({ signature: sig, ...latest }, 'confirmed');
      console.log(`  airdrop ok (${sig.slice(0, 12)}…)`);
      return;
    } catch (error) {
      console.warn(
        `  airdrop attempt ${attempt} failed: ${(error as Error).message?.slice(0, 120)}`
      );
      await sleep(4000 * attempt);
    }
  }
  const balance = await ctx.connection.getBalance(to);
  if (balance < 0.5 * LAMPORTS_PER_SOL) {
    throw new Error(
      `Devnet faucet exhausted and ${to.toBase58()} holds only ${balance / LAMPORTS_PER_SOL} SOL. ` +
        'Fund it manually (https://faucet.solana.com) and re-run pnpm e2e.'
    );
  }
}

/** Mint the ROOT meme: plain SPL token, 6 decimals, supply to the buyer. */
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
  const sig = await sendAndConfirmTransaction(ctx.connection, tx, [ctx.partner, mintKeypair], {
    commitment: 'confirmed',
  });
  return { mint: mintKeypair.publicKey, sig };
}

/** Buy a child with ROOT until its curve completes. */
async function buyUntilBonded(
  ctx: ChainContext,
  buyer: Keypair,
  childMint: PublicKey,
  rootDecimals: number
): Promise<string[]> {
  const sigs: string[] = [];
  for (let i = 0; i < 12; i++) {
    const info = await getDbcPoolByBaseMint(ctx, childMint);
    if (!info) throw new Error(`No DBC pool for ${childMint.toBase58()}`);
    if (isCurveComplete(info)) return sigs;

    const remaining = info.config.migrationQuoteThreshold.sub(info.state.quoteReserve);
    // Slight overshoot: DBC caps the fill at the migration threshold.
    const chunk = BN.min(
      remaining.muln(102).divn(100).add(new BN(1)),
      new BN(8).mul(new BN(10).pow(new BN(rootDecimals)))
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
    await sleep(500);
  }
  const info = await getDbcPoolByBaseMint(ctx, childMint);
  if (!info || !isCurveComplete(info)) {
    throw new Error(`Curve did not complete for ${childMint.toBase58()} after 12 buys`);
  }
  return sigs;
}

async function main(): Promise<void> {
  console.log('— MEMECEPTION e2e (devnet) —');
  const env = loadEnv({
    epochSeconds: 120,
    dbPath: path.join(PKG_ROOT, 'e2e.db'),
    partnerKeypairPath:
      process.env.PARTNER_KEYPAIR_PATH ?? path.join(PKG_ROOT, '.keys', 'partner.json'),
  });
  if (!/devnet|127\.0\.0\.1|localhost/.test(env.rpcUrl)) {
    throw new Error(`e2e only runs on devnet/localnet, got RPC ${env.rpcUrl}`);
  }

  for (const suffix of ['', '-wal', '-shm']) {
    const f = env.dbPath + suffix;
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  const ctx = new ChainContext(env);
  const registry = new Registry(env.dbPath);
  const warEngine = new WarEngine(ctx, registry, env);
  const report: Report = {
    network: env.rpcUrl,
    partner: ctx.partner.publicKey.toBase58(),
    rootMint: '',
    childA: {},
    childB: {},
    sigs: {},
    assertions: {},
  };

  try {
    // 1. Partner + tribe buyer funding.
    console.log(`1) partner ${ctx.partner.publicKey.toBase58()} — funding via devnet faucet`);
    await airdropWithRetries(ctx, ctx.partner.publicKey, 2);
    const buyer = loadOrCreateKeypair(path.join(PKG_ROOT, '.keys', 'buyer.json'));
    const transferTx = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: ctx.partner.publicKey,
        toPubkey: buyer.publicKey,
        lamports: 0.4 * LAMPORTS_PER_SOL,
      })
    );
    report.sigs.fundBuyer = await ctx.send(transferTx, [ctx.partner], 'fund-buyer');
    console.log(`   buyer ${buyer.publicKey.toBase58()}`);

    // 2. ROOT meme mint.
    console.log('2) minting ROOT (plain SPL, 6 decimals)');
    const { mint: rootMint, sig: rootSig } = await mintRoot(ctx, buyer);
    report.rootMint = rootMint.toBase58();
    report.sigs.mintRoot = rootSig;
    console.log(`   ROOT ${rootMint.toBase58()}`);

    // 3. Launch CHILD_A + CHILD_B under ROOT.
    console.log('3) launching CHILD_A / CHILD_B under ROOT (DEGEN, threshold 20 ROOT)');
    const launchA = await launchMeme(ctx, registry, env, {
      name: 'Memeception Child A',
      symbol: 'MEMEA',
      parentMint: rootMint.toBase58(),
      riskTier: 'DEGEN',
      migrationQuoteThresholdOverride: THRESHOLD_ROOT_UNITS,
    });
    const launchB = await launchMeme(ctx, registry, env, {
      name: 'Memeception Child B',
      symbol: 'MEMEB',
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
    console.log(`   epoch #${epoch.id} open (baseline snapshots taken)`);

    // 4. Tribe buys until both bond, then crank migrations.
    console.log('4) tribe buys ROOT -> children until both bond');
    report.sigs.buysA = await buyUntilBonded(ctx, buyer, mintA, ROOT_DECIMALS);
    report.sigs.buysB = await buyUntilBonded(ctx, buyer, mintB, ROOT_DECIMALS);

    console.log('   cranking migrations (DBC -> DAMM v2)');
    const migrated = await crankMigrations(ctx, registry);
    const migA = migrated.find((m) => m.mint === launchA.node.mint);
    const migB = migrated.find((m) => m.mint === launchB.node.mint);
    assertStep(report, 'both children migrated to DAMM v2', Boolean(migA && migB));
    report.childA.dammV2Pool = migA!.dammV2Pool;
    report.childB.dammV2Pool = migB!.dammV2Pool;
    report.sigs.migrateA = migA!.sigs;
    report.sigs.migrateB = migB!.sigs;
    console.log(`   A DAMM ${migA!.dammV2Pool}\n   B DAMM ${migB!.dammV2Pool}`);

    // 5. A out-raises B post-migration (extra tribe buy on A's DAMM pool).
    //    The swap is signed by the partner, so move some tribe ROOT into the
    //    partner's ATA first.
    console.log("5) extra tribe buy into A so A's Δ beats B's");
    const { getDammPool, dammSwap } = await import('../lib/damm');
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

    // 6. Close epoch -> battle.
    console.log('6) closing epoch -> matchmaking');
    const { battles } = await warEngine.closeCurrentEpoch();
    assertStep(
      report,
      'exactly one battle scheduled',
      battles.length === 1,
      `got ${battles.length}`
    );
    const battle = battles[0]!;
    assertStep(
      report,
      'battle is A vs B',
      [battle.nodeA, battle.nodeB].sort().join() ===
        [launchA.node.mint, launchB.node.mint].sort().join()
    );
    assertStep(
      report,
      'A wins the epoch',
      battle.winner === launchA.node.mint,
      `winner=${battle.winner} ΔA=${battle.scoreA} ΔB=${battle.scoreB}`
    );
    report.battle = {
      id: battle.id,
      scoreA: battle.scoreA,
      scoreB: battle.scoreB,
      winner: battle.winner,
    };

    // 7. Settle and verify on-chain effects.
    console.log('7) settling battle');
    const poolB = new PublicKey(migB!.dammV2Pool);
    const infoB = await getDammPool(ctx, poolB);
    const bQuoteVault = infoB.state.tokenAMint.equals(mintB)
      ? infoB.state.tokenBVault
      : infoB.state.tokenAVault;
    const aQuoteVault = infoA.state.tokenAMint.equals(mintA)
      ? infoA.state.tokenBVault
      : infoA.state.tokenAVault;
    const aQuoteBefore = await tokenAccountBalance(ctx, aQuoteVault);
    const bUnlockedBefore = (await getPartnerPositions(ctx, poolB)).reduce(
      (acc, p) => acc.add(p.state.unlockedLiquidity),
      new BN(0)
    );
    assertStep(report, 'B has partner unlocked LP before settlement', bUnlockedBefore.gtn(0));

    const settled = await settleBattle(ctx, registry, battle.id);
    const txRecords = JSON.parse(settled.settlementTxs) as Array<{ step: string; sig?: string }>;
    report.battle = { ...report.battle, status: settled.status, settlementTxs: txRecords };

    const bUnlockedAfter = (await getPartnerPositions(ctx, poolB)).reduce(
      (acc, p) => acc.add(p.state.unlockedLiquidity),
      new BN(0)
    );
    const partnerBBalance = await tokenBalance(ctx, mintB, ctx.partner.publicKey);
    const aQuoteAfter = await tokenAccountBalance(ctx, aQuoteVault);

    assertStep(report, 'battle row settled', settled.status === 'settled');
    assertStep(
      report,
      'settlement recorded tx sigs',
      txRecords.some((t) => t.sig)
    );
    assertStep(
      report,
      "B's partner unlocked LP fully drained",
      bUnlockedAfter.isZero(),
      bUnlockedAfter.toString()
    );
    assertStep(
      report,
      'drained B base tokens were burned (partner holds 0)',
      partnerBBalance.isZero(),
      partnerBBalance.toString()
    );
    assertStep(
      report,
      "A's DAMM quote liquidity strictly increased",
      aQuoteAfter.gt(aQuoteBefore),
      `${aQuoteBefore.toString()} -> ${aQuoteAfter.toString()}`
    );

    console.log('\n🏆 MEMECEPTION e2e PASSED');
  } finally {
    fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));
    console.log(`report: ${REPORT_PATH}`);
    registry.close();
  }
}

main().catch((error) => {
  console.error('\n❌ e2e failed:', error);
  process.exit(1);
});
