/**
 * 資料庫層：開發/單機用 node:sqlite（Node 內置，免原生編譯）。
 * 表結構對應 db/schema.sql（PostgreSQL 版）核心表；生產遷移見 README。
 */
import { DatabaseSync } from "node:sqlite";
import * as fs from "fs";
import * as path from "path";

export type Row = Record<string, any>;

export class Db {
  private db: DatabaseSync;
  constructor(file: string) {
    if (file !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.migrate();
  }
  private migrate() {
    this.db.exec(`
    CREATE TABLE IF NOT EXISTS users(
      id TEXT PRIMARY KEY, display_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS identities(
      id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id),
      kind TEXT NOT NULL, identifier_hash TEXT NOT NULL,
      banned INTEGER NOT NULL DEFAULT 0, UNIQUE(kind, identifier_hash));
    CREATE TABLE IF NOT EXISTS profiles(
      user_id TEXT PRIMARY KEY REFERENCES users(id),
      rank_flower TEXT NOT NULL DEFAULT 'xiaoshisuan',
      rank_points INTEGER NOT NULL DEFAULT 0,
      lifetime_points INTEGER NOT NULL DEFAULT 0,
      spendable_points INTEGER NOT NULL DEFAULT 500,
      market_points INTEGER NOT NULL DEFAULT 1000,
      trial_title TEXT NOT NULL DEFAULT 'xiaoshisuan',
      trial_started_at INTEGER, trial_ends_at INTEGER,
      trial_points INTEGER NOT NULL DEFAULT 0,
      ranked_matches INTEGER NOT NULL DEFAULT 0,
      champion_streak INTEGER NOT NULL DEFAULT 0,
      queue_days INTEGER NOT NULL DEFAULT 365,
      queue_position INTEGER NOT NULL DEFAULT 20233,
      vip_tier TEXT, vip_until INTEGER,
      jade_week TEXT, jade_badge INTEGER NOT NULL DEFAULT 0,
      menggong_week TEXT, menggong_badge INTEGER NOT NULL DEFAULT 0,
      checkin_badge INTEGER NOT NULL DEFAULT 0,
      footprint_badge INTEGER NOT NULL DEFAULT 0,
      graduated INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS ledger(
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL,
      currency TEXT NOT NULL, delta INTEGER NOT NULL, reason TEXT NOT NULL,
      ref TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS inventory(
      user_id TEXT NOT NULL, item_id TEXT NOT NULL, qty INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(user_id,item_id));
    CREATE TABLE IF NOT EXISTS rooms(
      code TEXT PRIMARY KEY, host_id TEXT NOT NULL, settings TEXT NOT NULL,
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS matches(
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, format TEXT NOT NULL,
      players INTEGER NOT NULL, is_private INTEGER NOT NULL, seed TEXT NOT NULL,
      started_at INTEGER NOT NULL, ended_at INTEGER, end_reason TEXT);
    CREATE TABLE IF NOT EXISTS match_players(
      match_id TEXT NOT NULL, user_id TEXT NOT NULL, seat INTEGER NOT NULL,
      final_points INTEGER, placement INTEGER, PRIMARY KEY(match_id,user_id));
    CREATE TABLE IF NOT EXISTS actions(
      id INTEGER PRIMARY KEY AUTOINCREMENT, match_id TEXT NOT NULL,
      hand_index INTEGER NOT NULL, seat INTEGER NOT NULL, action TEXT NOT NULL,
      tile TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS warnings(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, level INTEGER NOT NULL,
      reason TEXT NOT NULL, created_at INTEGER NOT NULL, acknowledged_at INTEGER);
    CREATE TABLE IF NOT EXISTS bans(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL,
      created_at INTEGER NOT NULL, appeal_deadline INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS appeals(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, ban_id TEXT,
      text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS market_stock(
      item_id TEXT PRIMARY KEY, stock INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS listings(
      id TEXT PRIMARY KEY, seller_id TEXT NOT NULL, item_id TEXT NOT NULL,
      price INTEGER NOT NULL, guard_npc TEXT, status TEXT NOT NULL DEFAULT 'open',
      created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS market_tx(
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL,
      item_id TEXT, detail TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS invites(
      code TEXT PRIMARY KEY, inviter_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'unused',
      invitee_id TEXT, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS temple_prayers(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, temple TEXT NOT NULL,
      action TEXT NOT NULL, method TEXT, cost INTEGER NOT NULL DEFAULT 0,
      fortune TEXT, day_key TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS bridge_checkins(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      nickname TEXT NOT NULL, preference TEXT NOT NULL,
      code TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'issued',
      created_at INTEGER NOT NULL, stamped_at INTEGER, certified_at INTEGER,
      handprinted_at INTEGER, left_foot_at INTEGER, right_foot_at INTEGER, footprint_at INTEGER);
    CREATE TABLE IF NOT EXISTS reincarnation_apps(
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, npc TEXT NOT NULL,
      cost INTEGER NOT NULL, days INTEGER NOT NULL, created_at INTEGER NOT NULL);
    `);
    // 舊資料庫遷移：孟公玉石橋（第二段）每週獎勵／徽記欄位
    const cols = this.all("PRAGMA table_info(profiles)").map((r) => r.name);
    if (!cols.includes("menggong_week"))
      this.db.exec("ALTER TABLE profiles ADD COLUMN menggong_week TEXT");
    if (!cols.includes("menggong_badge"))
      this.db.exec("ALTER TABLE profiles ADD COLUMN menggong_badge INTEGER NOT NULL DEFAULT 0");
    if (!cols.includes("checkin_badge"))
      this.db.exec("ALTER TABLE profiles ADD COLUMN checkin_badge INTEGER NOT NULL DEFAULT 0");
    if (!cols.includes("footprint_badge"))
      this.db.exec("ALTER TABLE profiles ADD COLUMN footprint_badge INTEGER NOT NULL DEFAULT 0");
    // 黑鑽碳地板腳印認證（第四步）：舊庫加欄；已完成手印嘅舊 certified 退回 handprinted 待腳印
    const ccols = this.all("PRAGMA table_info(bridge_checkins)").map((r) => r.name);
    for (const col of ["handprinted_at", "left_foot_at", "right_foot_at", "footprint_at"])
      if (!ccols.includes(col)) this.db.exec(`ALTER TABLE bridge_checkins ADD COLUMN ${col} INTEGER`);
    this.db.exec("UPDATE bridge_checkins SET handprinted_at=COALESCE(handprinted_at,certified_at), status='handprinted' WHERE status='certified' AND footprint_at IS NULL");
  }
  run(sql: string, ...p: any[]) { return this.db.prepare(sql).run(...p); }
  get(sql: string, ...p: any[]): Row | undefined { return this.db.prepare(sql).get(...p) as Row | undefined; }
  all(sql: string, ...p: any[]): Row[] { return this.db.prepare(sql).all(...p) as Row[]; }
  tx<T>(fn: () => T): T {
    this.db.exec("BEGIN");
    try { const r = fn(); this.db.exec("COMMIT"); return r; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }
}
