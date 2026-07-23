import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import {
  BattleRow,
  BattleStatus,
  ConfigRow,
  EpochRow,
  NodeRow,
  PendingLpRow,
  RiskTier,
  SnapshotRow,
} from './types';

/**
 * Tree registry backed by SQLite. Holds the meme tree (nodes), the lazily
 * created DBC configs, war epochs, battles and score snapshots.
 */
export class Registry {
  readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        mint TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        symbol TEXT NOT NULL,
        uri TEXT,
        parentMint TEXT REFERENCES nodes(mint),
        quoteMint TEXT,
        configKey TEXT,
        dbcPool TEXT,
        dammV2Pool TEXT,
        depth INTEGER NOT NULL DEFAULT 0,
        riskTier TEXT,
        decimals INTEGER NOT NULL DEFAULT 6,
        createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(parentMint);

      CREATE TABLE IF NOT EXISTS configs (
        quoteMint TEXT NOT NULL,
        riskTier TEXT NOT NULL,
        configKey TEXT NOT NULL,
        migrationQuoteThreshold TEXT NOT NULL,
        createdAt INTEGER NOT NULL,
        PRIMARY KEY (quoteMint, riskTier)
      );

      CREATE TABLE IF NOT EXISTS epochs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        startTs INTEGER NOT NULL,
        endTs INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open'
      );

      CREATE TABLE IF NOT EXISTS battles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        epochId INTEGER NOT NULL REFERENCES epochs(id),
        parentMint TEXT NOT NULL,
        nodeA TEXT NOT NULL,
        nodeB TEXT NOT NULL,
        scoreA REAL NOT NULL,
        scoreB REAL NOT NULL,
        winner TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        settlementTxs TEXT NOT NULL DEFAULT '[]',
        createdAt INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS snapshots (
        epochId INTEGER NOT NULL REFERENCES epochs(id),
        mint TEXT NOT NULL,
        quoteReserve TEXT NOT NULL,
        score REAL NOT NULL,
        takenAt INTEGER NOT NULL,
        PRIMARY KEY (epochId, mint)
      );

      CREATE TABLE IF NOT EXISTS pending_lp (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        battleId INTEGER NOT NULL REFERENCES battles(id),
        winnerMint TEXT NOT NULL,
        baseAmount TEXT NOT NULL DEFAULT '0',
        quoteAmount TEXT NOT NULL DEFAULT '0',
        status TEXT NOT NULL DEFAULT 'pending',
        createdAt INTEGER NOT NULL
      );
    `);
  }

  // ---------------------------------------------------------------- nodes

  insertNode(node: Omit<NodeRow, 'createdAt'> & { createdAt?: number }): NodeRow {
    const row: NodeRow = { ...node, createdAt: node.createdAt ?? Math.floor(Date.now() / 1000) };
    this.db
      .prepare(
        `INSERT INTO nodes (mint, name, symbol, uri, parentMint, quoteMint, configKey, dbcPool, dammV2Pool, depth, riskTier, decimals, createdAt)
         VALUES (@mint, @name, @symbol, @uri, @parentMint, @quoteMint, @configKey, @dbcPool, @dammV2Pool, @depth, @riskTier, @decimals, @createdAt)`
      )
      .run(row);
    return row;
  }

  getNode(mint: string): NodeRow | undefined {
    return this.db.prepare('SELECT * FROM nodes WHERE mint = ?').get(mint) as NodeRow | undefined;
  }

  allNodes(): NodeRow[] {
    return this.db.prepare('SELECT * FROM nodes ORDER BY depth, createdAt').all() as NodeRow[];
  }

  children(parentMint: string): NodeRow[] {
    return this.db
      .prepare('SELECT * FROM nodes WHERE parentMint = ? ORDER BY createdAt')
      .all(parentMint) as NodeRow[];
  }

  roots(): NodeRow[] {
    return this.db
      .prepare('SELECT * FROM nodes WHERE parentMint IS NULL ORDER BY createdAt')
      .all() as NodeRow[];
  }

  /** All nodes in the subtree rooted at `mint` (inclusive). */
  subtree(mint: string): NodeRow[] {
    const out: NodeRow[] = [];
    const start = this.getNode(mint);
    if (!start) return out;
    const stack: NodeRow[] = [start];
    while (stack.length > 0) {
      const node = stack.pop() as NodeRow;
      out.push(node);
      stack.push(...this.children(node.mint));
    }
    return out;
  }

  setDammV2Pool(mint: string, dammV2Pool: string): void {
    this.db.prepare('UPDATE nodes SET dammV2Pool = ? WHERE mint = ?').run(dammV2Pool, mint);
  }

  // -------------------------------------------------------------- configs

  getConfig(quoteMint: string, riskTier: RiskTier): ConfigRow | undefined {
    return this.db
      .prepare('SELECT * FROM configs WHERE quoteMint = ? AND riskTier = ?')
      .get(quoteMint, riskTier) as ConfigRow | undefined;
  }

  insertConfig(config: Omit<ConfigRow, 'createdAt'>): ConfigRow {
    const row: ConfigRow = { ...config, createdAt: Math.floor(Date.now() / 1000) };
    this.db
      .prepare(
        `INSERT INTO configs (quoteMint, riskTier, configKey, migrationQuoteThreshold, createdAt)
         VALUES (@quoteMint, @riskTier, @configKey, @migrationQuoteThreshold, @createdAt)`
      )
      .run(row);
    return row;
  }

  // --------------------------------------------------------------- epochs

  currentEpoch(): EpochRow | undefined {
    return this.db
      .prepare("SELECT * FROM epochs WHERE status = 'open' ORDER BY id DESC LIMIT 1")
      .get() as EpochRow | undefined;
  }

  getEpoch(id: number): EpochRow | undefined {
    return this.db.prepare('SELECT * FROM epochs WHERE id = ?').get(id) as EpochRow | undefined;
  }

  openEpoch(startTs: number, endTs: number): EpochRow {
    const info = this.db
      .prepare("INSERT INTO epochs (startTs, endTs, status) VALUES (?, ?, 'open')")
      .run(startTs, endTs);
    return this.getEpoch(Number(info.lastInsertRowid)) as EpochRow;
  }

  closeEpoch(id: number): void {
    this.db.prepare("UPDATE epochs SET status = 'closed' WHERE id = ?").run(id);
  }

  // -------------------------------------------------------------- battles

  insertBattle(
    battle: Omit<BattleRow, 'id' | 'createdAt' | 'settlementTxs' | 'status'>
  ): BattleRow {
    const info = this.db
      .prepare(
        `INSERT INTO battles (epochId, parentMint, nodeA, nodeB, scoreA, scoreB, winner, status, settlementTxs, createdAt)
         VALUES (@epochId, @parentMint, @nodeA, @nodeB, @scoreA, @scoreB, @winner, 'pending', '[]', @createdAt)`
      )
      .run({ ...battle, createdAt: Math.floor(Date.now() / 1000) });
    return this.getBattle(Number(info.lastInsertRowid)) as BattleRow;
  }

  getBattle(id: number): BattleRow | undefined {
    return this.db.prepare('SELECT * FROM battles WHERE id = ?').get(id) as BattleRow | undefined;
  }

  allBattles(): BattleRow[] {
    return this.db.prepare('SELECT * FROM battles ORDER BY id DESC').all() as BattleRow[];
  }

  battlesByStatus(status: BattleStatus): BattleRow[] {
    return this.db.prepare('SELECT * FROM battles WHERE status = ?').all(status) as BattleRow[];
  }

  updateBattle(
    id: number,
    fields: Partial<Pick<BattleRow, 'status' | 'settlementTxs' | 'winner'>>
  ): BattleRow {
    const battle = this.getBattle(id);
    if (!battle) throw new Error(`Battle ${id} not found`);
    const next = { ...battle, ...fields };
    this.db
      .prepare(
        'UPDATE battles SET status = @status, settlementTxs = @settlementTxs, winner = @winner WHERE id = @id'
      )
      .run(next);
    return this.getBattle(id) as BattleRow;
  }

  // ------------------------------------------------------------ snapshots

  upsertSnapshot(snapshot: SnapshotRow): void {
    this.db
      .prepare(
        `INSERT INTO snapshots (epochId, mint, quoteReserve, score, takenAt)
         VALUES (@epochId, @mint, @quoteReserve, @score, @takenAt)
         ON CONFLICT(epochId, mint) DO UPDATE SET quoteReserve=@quoteReserve, score=@score, takenAt=@takenAt`
      )
      .run(snapshot);
  }

  getSnapshot(epochId: number, mint: string): SnapshotRow | undefined {
    return this.db
      .prepare('SELECT * FROM snapshots WHERE epochId = ? AND mint = ?')
      .get(epochId, mint) as SnapshotRow | undefined;
  }

  // ----------------------------------------------------------- pending LP

  insertPendingLp(
    battleId: number,
    winnerMint: string,
    baseAmount: string,
    quoteAmount: string
  ): PendingLpRow {
    const info = this.db
      .prepare(
        "INSERT INTO pending_lp (battleId, winnerMint, baseAmount, quoteAmount, status, createdAt) VALUES (?, ?, ?, ?, 'pending', ?)"
      )
      .run(battleId, winnerMint, baseAmount, quoteAmount, Math.floor(Date.now() / 1000));
    return this.db
      .prepare('SELECT * FROM pending_lp WHERE id = ?')
      .get(Number(info.lastInsertRowid)) as PendingLpRow;
  }

  pendingLpForMint(winnerMint: string): PendingLpRow[] {
    return this.db
      .prepare("SELECT * FROM pending_lp WHERE winnerMint = ? AND status = 'pending'")
      .all(winnerMint) as PendingLpRow[];
  }

  markPendingLpDone(id: number): void {
    this.db.prepare("UPDATE pending_lp SET status = 'done' WHERE id = ?").run(id);
  }

  close(): void {
    this.db.close();
  }
}
