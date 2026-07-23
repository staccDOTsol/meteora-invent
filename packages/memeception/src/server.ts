import Fastify, { FastifyInstance } from 'fastify';
import fs from 'fs';
import path from 'path';
import { Registry } from './db';
import { Env, loadEnv } from './env';
import { launchMeme } from './launch';
import { ChainContext } from './lib/chain';
import { LivePoolProvider } from './liveProvider';
import { crankMigrations } from './migrationCrank';
import { scoreDenom, subtreeScore } from './scorekeeper';
import { settleBattle } from './settlement';
import { BattleRow, LaunchRequest, NodeRow } from './types';
import { WarEngine } from './warEngine';

export interface ServerDeps {
  ctx: ChainContext;
  registry: Registry;
  env: Env;
}

interface TreeNode extends NodeRow {
  score: number;
  scoreDenom: string;
  children: TreeNode[];
}

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { ctx, registry, env } = deps;
  const warEngine = new WarEngine(ctx, registry, env);
  const app = Fastify({ logger: false });

  const dashboardPath = path.join(__dirname, '..', 'public', 'index.html');

  app.get('/', async (_req, reply) => {
    reply.type('text/html');
    return fs.readFileSync(dashboardPath, 'utf8');
  });

  app.post<{ Body: LaunchRequest }>('/launch', async (req, reply) => {
    const body = req.body;
    if (!body?.name || !body?.symbol) {
      reply.code(400);
      return { error: 'name and symbol are required' };
    }
    if (body.riskTier && body.riskTier !== 'DEGEN' && body.riskTier !== 'TURTLE') {
      reply.code(400);
      return { error: "riskTier must be 'DEGEN' or 'TURTLE'" };
    }
    try {
      const result = await launchMeme(ctx, registry, env, body);
      await warEngine.ensureOpenEpoch();
      return result;
    } catch (error) {
      reply.code(500);
      return { error: String(error instanceof Error ? error.message : error) };
    }
  });

  app.get('/tree', async () => {
    const provider = new LivePoolProvider(ctx, registry);
    const buildNode = async (node: NodeRow): Promise<TreeNode> => {
      const denom = scoreDenom(node);
      const score = await subtreeScore(registry, provider, node.mint, denom);
      const children = [] as TreeNode[];
      for (const child of registry.children(node.mint)) {
        children.push(await buildNode(child));
      }
      return { ...node, score: score.toNumber(), scoreDenom: denom, children };
    };
    const roots: TreeNode[] = [];
    for (const root of registry.roots()) {
      roots.push(await buildNode(root));
    }
    return { epoch: registry.currentEpoch(), roots };
  });

  app.get<{ Params: { mint: string } }>('/node/:mint', async (req, reply) => {
    const node = registry.getNode(req.params.mint);
    if (!node) {
      reply.code(404);
      return { error: 'node not found' };
    }
    const provider = new LivePoolProvider(ctx, registry);
    const denom = scoreDenom(node);
    const score = await subtreeScore(registry, provider, node.mint, denom);
    return {
      ...node,
      score: score.toNumber(),
      scoreDenom: denom,
      subtree: registry.subtree(node.mint).map((n) => n.mint),
    };
  });

  app.get('/epochs/current', async () => {
    const epoch = registry.currentEpoch();
    if (!epoch) return { epoch: null };
    const now = Math.floor(Date.now() / 1000);
    return { epoch, secondsRemaining: Math.max(0, epoch.endTs - now) };
  });

  app.get('/battles', async () => {
    return registry.allBattles().map(withParsedTxs);
  });

  app.post('/admin/epoch/close', async (_req, reply) => {
    try {
      await warEngine.ensureOpenEpoch();
      const { epoch, battles } = await warEngine.closeCurrentEpoch();
      return { closedEpoch: epoch, battles: battles.map(withParsedTxs) };
    } catch (error) {
      reply.code(500);
      return { error: String(error instanceof Error ? error.message : error) };
    }
  });

  app.post<{ Params: { battleId: string } }>('/admin/settle/:battleId', async (req, reply) => {
    try {
      const battle = await settleBattle(ctx, registry, Number(req.params.battleId));
      return withParsedTxs(battle);
    } catch (error) {
      reply.code(500);
      return { error: String(error instanceof Error ? error.message : error) };
    }
  });

  app.post('/admin/crank', async (_req, reply) => {
    try {
      return { migrated: await crankMigrations(ctx, registry) };
    } catch (error) {
      reply.code(500);
      return { error: String(error instanceof Error ? error.message : error) };
    }
  });

  return app;
}

function withParsedTxs(battle: BattleRow) {
  return { ...battle, settlementTxs: JSON.parse(battle.settlementTxs || '[]') };
}

async function main() {
  const env = loadEnv();
  const ctx = new ChainContext(env);
  const registry = new Registry(env.dbPath);
  const warEngine = new WarEngine(ctx, registry, env);

  await warEngine.ensureOpenEpoch();
  const app = await buildServer({ ctx, registry, env });

  // Background cranks: migrations + epoch auto-close.
  const poll = setInterval(async () => {
    try {
      const migrated = await crankMigrations(ctx, registry);
      for (const m of migrated) {
        console.log(`[crank] migrated ${m.mint} -> DAMM v2 ${m.dammV2Pool} (${m.sigs.join(', ')})`);
      }
      const epoch = registry.currentEpoch();
      if (epoch && Math.floor(Date.now() / 1000) >= epoch.endTs) {
        const { battles } = await warEngine.closeCurrentEpoch();
        console.log(`[war] epoch ${epoch.id} closed; ${battles.length} battle(s) scheduled`);
      }
    } catch (error) {
      console.error('[poll] error:', error instanceof Error ? error.message : error);
    }
  }, env.scorePollSeconds * 1000);
  poll.unref();

  await app.listen({ port: env.port, host: '0.0.0.0' });
  console.log(
    `MEMECEPTION server on http://localhost:${env.port} (partner ${ctx.partner.publicKey.toBase58()})`
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
