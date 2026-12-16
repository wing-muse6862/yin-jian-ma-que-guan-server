/**
 * 權威牌局：伺服器洗牌發牌、驗證每一步、結算。
 * 客戶端只送意圖（discard/call/win/riichi），唔信客戶端狀態。
 * 計分 v1 簡化（固定分），三模式番數/yaku 引擎屬下一階段，介面已預留 mode。
 */
import { createHash, randomBytes } from "crypto";
import {
  BENCHMARK_POINTS, START_POINTS, WINDS, decideHandEnd, scheduledHands,
  type MatchFormat, type PlayerCount, type Wind,
} from "../../../packages/engine/src/index";

export type Tile = string; // m1..m9 p1..p9 s1..s9 z1..z7

export interface Meld { kind: "pon" | "chi" | "kan"; tiles: Tile[]; from: number }
export interface SeatState {
  userId: string; name: string; hand: Tile[]; melds: Meld[];
  discards: Tile[]; riichi: boolean; connected: boolean; afkCount: number;
}
export interface ClaimOffer { seat: number; canRon: boolean; canPon: boolean; canKan: boolean; canChi: boolean }

const idx = (t: Tile) => (t[0] === "m" ? 0 : t[0] === "p" ? 9 : t[0] === "s" ? 18 : 27) + (Number(t[1]) - 1);
function counts(hand: Tile[]): number[] { const c = new Array(34).fill(0); for (const t of hand) c[idx(t)]++; return c; }
function removeSets(c: number[], sets: number): boolean {
  if (sets === 0) return c.every((v) => v === 0);
  const i = c.findIndex((v) => v > 0); if (i < 0) return false;
  if (c[i] >= 3) { c[i] -= 3; if (removeSets(c, sets - 1)) return true; c[i] += 3; }
  if (i < 27 && i % 9 <= 6 && c[i + 1] > 0 && c[i + 2] > 0) {
    c[i]--; c[i + 1]--; c[i + 2]--;
    if (removeSets(c, sets - 1)) return true;
    c[i]++; c[i + 1]++; c[i + 2]++;
  }
  return false;
}
export function canWin(hand: Tile[], meldCount: number): boolean {
  if (meldCount === 0 && hand.length === 14) { // 七對子
    const c = counts(hand); if (c.filter((v) => v === 2).length === 7) return true;
  }
  const c = counts(hand);
  for (let i = 0; i < 34; i++) if (c[i] >= 2) {
    c[i] -= 2; if (removeSets([...c], (hand.length - 2) / 3)) return true; c[i] += 2;
  }
  return false;
}
export function tenpaiWaits(hand: Tile[], meldCount: number): Tile[] {
  if (hand.length % 3 !== 1) return []; // 13隻或台麻16隻
  const waits: Tile[] = []; const c = counts(hand);
  for (let i = 0; i < 34; i++) {
    if (c[i] >= 4) continue;
    const t = `${"mpsz"[Math.floor(i / 9)]}${(i % 9) + 1}`;
    if (canWin([...hand, t], meldCount)) waits.push(t);
  }
  return waits;
}
function buildWall(players: PlayerCount, seed: string): Tile[] {
  const wall: Tile[] = [];
  for (const suit of ["m", "p", "s"]) for (let n = 1; n <= 9; n++) {
    if (players === 3 && suit === "m" && n >= 2 && n <= 8) continue; // 三麻去萬子中張
    for (let k = 0; k < 4; k++) wall.push(`${suit}${n}`);
  }
  for (let n = 1; n <= 7; n++) for (let k = 0; k < 4; k++) wall.push(`z${n}`);
  // 種子洗牌（賽後可重播驗證）
  let h = createHash("sha256").update(seed).digest();
  let counter = 0;
  const rand = () => { if (counter >= 28) { h = createHash("sha256").update(h).digest(); counter = 0; }
    const v = h.readUInt32BE(counter) / 0xffffffff; counter += 4; return v; };
  for (let i = wall.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [wall[i], wall[j]] = [wall[j], wall[i]]; }
  return wall;
}
const sortHand = (h: Tile[]) => h.sort((a, b) => idx(a) - idx(b));

export interface MatchConfig {
  mode: "hk" | "gd" | "jp" | "tw"; format: MatchFormat; players: PlayerCount;
  isPrivate: boolean; tobiEnabled: boolean; autoPlayAllowed: boolean;
}
export type GameEvent = { type: string; [k: string]: any };

export class Match {
  id = randomBytes(8).toString("hex");
  seed = randomBytes(16).toString("hex");
  seats: SeatState[] = [];
  points: number[] = [];
  dealer = 0; honba = 0; handIndex = 0; // 已打局數（含連莊）
  windIdx = 0; handInWind = 0; inExtension = false;
  wall: Tile[] = []; turn = 0; phase: "discard" | "claim" | "over" = "discard";
  lastDiscard: { seat: number; tile: Tile } | null = null;
  claimResponses = new Map<number, string>();
  riichiSticks = 0; finished = false; endReason = "";
  private claimTimer: NodeJS.Timeout | null = null;
  private turnTimer: NodeJS.Timeout | null = null;
  constructor(public cfg: MatchConfig, players: { userId: string; name: string }[],
              private emit: (ev: GameEvent, toSeat?: number) => void,
              private onAction: (seat: number, action: string, tile?: string) => void,
              private onFinish: (m: Match) => void,
              private turnSeconds = 30, private claimSeconds = 8) {
    this.seats = players.map((p) => ({ userId: p.userId, name: p.name, hand: [], melds: [],
      discards: [], riichi: false, connected: true, afkCount: 0 }));
    this.points = players.map(() => START_POINTS[cfg.players]);
  }
  get scheduled() { return scheduledHands(this.cfg.format, this.cfg.players); }
  private scheduledDone() { return this.windIdx * this.cfg.players + this.handInWind; } // 已完成預定局

  start() { this.startHand(); }
  private startHand() {
    this.wall = buildWall(this.cfg.players, `${this.seed}:${this.handIndex}`);
    for (const s of this.seats) { s.hand = []; s.melds = []; s.discards = []; s.riichi = false; }
    const dealN = this.cfg.mode === "tw" ? 16 : 13; // 台灣牌16隻
    for (let r = 0; r < dealN; r++) for (const s of this.seats) s.hand.push(this.wall.pop()!);
    for (const s of this.seats) sortHand(s.hand);
    this.turn = this.dealer; this.phase = "discard"; this.lastDiscard = null;
    this.drawFor(this.dealer, true);
    this.emit({ type: "hand_start", wind: WINDS[this.windIdx], handInWind: this.handInWind + 1,
      dealer: this.dealer, honba: this.honba, points: this.points, inExtension: this.inExtension });
    this.pushState(); this.armTurnTimer();
  }
  private drawFor(seat: number, silent = false) {
    const t = this.wall.pop(); if (!t) return this.exhaustiveDraw();
    this.seats[seat].hand.push(t);
    if (!silent) this.emit({ type: "draw", seat, tile: t }, seat);
    this.emit({ type: "drawn", seat, wallLeft: this.wall.length });
    this.hint(seat);
  }
  private hint(seat: number) { // 聽牌提示只俾本人
    const s = this.seats[seat];
    const waits = s.hand.length % 3 === 1 ? tenpaiWaits(s.hand, s.melds.length)
      : [...new Set(s.hand)].flatMap((t) => tenpaiWaits(s.hand.filter((x, i) => i !== s.hand.indexOf(t)), s.melds.length));
    this.emit({ type: "tenpai_hint", tenpai: waits.length > 0, waits: [...new Set(waits)] }, seat);
  }
  snapshotFor(seat: number) {
    return { matchId: this.id, cfg: this.cfg, yourSeat: seat, points: this.points,
      dealer: this.dealer, honba: this.honba, wind: WINDS[this.windIdx],
      handInWind: this.handInWind + 1, turn: this.turn, phase: this.phase,
      wallLeft: this.wall.length, inExtension: this.inExtension,
      seats: this.seats.map((s, i) => ({ name: s.name, connected: s.connected,
        handCount: s.hand.length, hand: i === seat ? [...s.hand] : undefined,
        melds: s.melds, discards: s.discards, riichi: s.riichi })) };
  }
  private pushState() { for (let i = 0; i < this.seats.length; i++)
    this.emit({ type: "state", state: this.snapshotFor(i) }, i); }

  private armTurnTimer() {
    if (this.turnTimer) clearTimeout(this.turnTimer);
    this.turnTimer = setTimeout(() => { // 逾時摸切（排位唔智能托管）
      if (this.finished || this.phase !== "discard") return;
      const s = this.seats[this.turn]; s.afkCount++;
      const t = s.hand[s.hand.length - 1];
      this.emit({ type: "afk_warning", seat: this.turn, afkCount: s.afkCount });
      this.doDiscard(this.turn, t, true);
    }, this.turnSeconds * 1000);
  }

  discard(seat: number, tile: Tile, riichi = false): string | null {
    if (this.phase !== "discard" || seat !== this.turn) return "唔係你回合";
    const s = this.seats[seat];
    if (s.riichi && tile !== s.hand[s.hand.length - 1]) return "立直後只可摸切";
    if (riichi) {
      if (this.cfg.mode !== "jp") return "只有日麻可立直";
      if (s.melds.length > 0 || s.riichi) return "門清先可立直";
      const rest = [...s.hand]; rest.splice(rest.indexOf(tile), 1);
      if (tenpaiWaits(rest, 0).length === 0) return "打呢張未聽牌，唔可立直";
      s.riichi = true; this.points[seat] -= 1000; this.riichiSticks++;
      this.emit({ type: "riichi", seat }); this.onAction(seat, "riichi", tile);
    }
    return this.doDiscard(seat, tile, false);
  }
  private doDiscard(seat: number, tile: Tile, timeout: boolean): string | null {
    const s = this.seats[seat]; const i = s.hand.indexOf(tile);
    if (i < 0) return "手牌冇呢張";
    s.hand.splice(i, 1); sortHand(s.hand); s.discards.push(tile);
    this.lastDiscard = { seat, tile }; this.phase = "claim"; this.claimResponses.clear();
    this.onAction(seat, timeout ? "tsumogiri_timeout" : "discard", tile);
    this.emit({ type: "discard", seat, tile, timeout });
    const offers = this.claimOffers(seat, tile);
    if (offers.length === 0) return this.nextTurn(), null;
    for (const o of offers) this.emit({ type: "claim_offer", ...o, tile, from: seat }, o.seat);
    if (this.claimTimer) clearTimeout(this.claimTimer);
    this.claimTimer = setTimeout(() => this.resolveClaims(), this.claimSeconds * 1000);
    this.pushState(); return null;
  }
  private claimOffers(from: number, tile: Tile): ClaimOffer[] {
    const offers: ClaimOffer[] = [];
    for (let i = 0; i < this.seats.length; i++) {
      if (i === from) continue;
      const s = this.seats[i]; const n = s.hand.filter((t) => t === tile).length;
      const furiten = s.discards.some((d) => tenpaiWaits(s.hand, s.melds.length).includes(d));
      const canRon = canWin([...s.hand, tile], s.melds.length) && !(this.cfg.mode === "jp" && furiten);
      const next = (from + 1) % this.seats.length;
      const canChi = i === next && this.cfg.players === 4 && tile[0] !== "z" && this.chiOptions(s.hand, tile).length > 0;
      if (canRon || n >= 2 || canChi)
        offers.push({ seat: i, canRon, canPon: n >= 2, canKan: n >= 3, canChi });
    }
    return offers;
  }
  private chiOptions(hand: Tile[], tile: Tile): Tile[][] {
    const suit = tile[0], n = Number(tile[1]); const opts: Tile[][] = [];
    for (const [a, b] of [[n - 2, n - 1], [n - 1, n + 1], [n + 1, n + 2]])
      if (a >= 1 && b <= 9 && hand.includes(`${suit}${a}`) && hand.includes(`${suit}${b}`))
        opts.push([`${suit}${a}`, `${suit}${b}`]);
    return opts;
  }
  claim(seat: number, kind: "ron" | "pon" | "chi" | "kan" | "pass"): string | null {
    if (this.phase !== "claim" || !this.lastDiscard) return "而家唔係鳴牌階段";
    this.claimResponses.set(seat, kind);
    const offers = this.claimOffers(this.lastDiscard.seat, this.lastDiscard.tile);
    if (offers.every((o) => this.claimResponses.has(o.seat))) this.resolveClaims();
    return null;
  }
  private resolveClaims() {
    if (this.phase !== "claim" || !this.lastDiscard) return;
    if (this.claimTimer) clearTimeout(this.claimTimer);
    const { seat: from, tile } = this.lastDiscard;
    const pick = (kind: string) => [...this.claimResponses.entries()].find(([, v]) => v === kind)?.[0];
    const ron = pick("ron");
    if (ron !== undefined) return this.settleWin(ron, from);
    const ponKan = pick("kan") ?? pick("pon");
    if (ponKan !== undefined) {
      const kind = this.claimResponses.get(ponKan) as "pon" | "kan";
      const s = this.seats[ponKan]; const need = kind === "kan" ? 3 : 2;
      for (let k = 0; k < need; k++) s.hand.splice(s.hand.indexOf(tile), 1);
      s.melds.push({ kind, tiles: Array(need + 1).fill(tile), from });
      this.seats[from].discards.pop();
      this.turn = ponKan; this.phase = "discard"; this.lastDiscard = null;
      this.onAction(ponKan, kind, tile);
      this.emit({ type: "call", seat: ponKan, kind, tile });
      if (kind === "kan") this.drawFor(ponKan);
      this.pushState(); this.armTurnTimer(); return;
    }
    const chi = pick("chi");
    if (chi !== undefined) {
      const s = this.seats[chi]; const opt = this.chiOptions(s.hand, tile)[0];
      if (opt) {
        for (const t of opt) s.hand.splice(s.hand.indexOf(t), 1);
        s.melds.push({ kind: "chi", tiles: [...opt, tile].sort(), from });
        this.seats[from].discards.pop();
        this.turn = chi; this.phase = "discard"; this.lastDiscard = null;
        this.onAction(chi, "chi", tile);
        this.emit({ type: "call", seat: chi, kind: "chi", tile });
        this.pushState(); this.armTurnTimer(); return;
      }
    }
    this.nextTurn();
  }
  private nextTurn() {
    this.phase = "discard"; this.lastDiscard = null;
    this.turn = (this.turn + 1) % this.seats.length;
    if (this.wall.length <= 0) return this.exhaustiveDraw();
    this.drawFor(this.turn); this.pushState(); this.armTurnTimer();
  }
  tsumo(seat: number): string | null {
    if (this.phase !== "discard" || seat !== this.turn) return "唔係你回合";
    const s = this.seats[seat];
    if (!canWin(s.hand, s.melds.length)) return "未食糊";
    this.settleWin(seat, -1); return null;
  }
  private settleWin(winner: number, from: number) {
    if (this.turnTimer) clearTimeout(this.turnTimer);
    const dealerWin = winner === this.dealer;
    const base = dealerWin ? 12000 : 8000; const honbaPay = this.honba * 300;
    if (from >= 0) { const pay = base + honbaPay; this.points[from] -= pay; this.points[winner] += pay; }
    else for (let i = 0; i < this.seats.length; i++) if (i !== winner) {
      const pay = Math.ceil((base + honbaPay) / (this.seats.length - 1) / 100) * 100;
      this.points[i] -= pay; this.points[winner] += pay;
    }
    this.points[winner] += this.riichiSticks * 1000; this.riichiSticks = 0;
    this.onAction(winner, from >= 0 ? "ron" : "tsumo");
    this.emit({ type: "win", winner, from, points: this.points });
    this.endHand(dealerWin, false);
  }
  private exhaustiveDraw() {
    if (this.turnTimer) clearTimeout(this.turnTimer);
    const tenpai = this.seats.map((s) => tenpaiWaits(s.hand.slice(0, (this.cfg.mode === "tw" ? 16 : 13) - s.melds.length * 3), s.melds.length).length > 0);
    const tCount = tenpai.filter(Boolean).length;
    if (tCount > 0 && tCount < this.seats.length)
      this.seats.forEach((_, i) => { this.points[i] += tenpai[i] ? 3000 / tCount : -3000 / (this.seats.length - tCount); });
    this.emit({ type: "draw_game", tenpai, points: this.points });
    this.endHand(false, tenpai[this.dealer]);
  }
  private endHand(dealerWon: boolean, dealerTenpai: boolean) {
    this.handIndex++;
    const isLast = !this.inExtension && this.scheduledDone() + 1 >= this.scheduled;
    const decision = decideHandEnd({
      points: this.points, players: this.cfg.players, format: this.cfg.format,
      isPrivateRoom: this.cfg.isPrivate, tobiEnabled: this.cfg.tobiEnabled,
      inExtension: this.inExtension, dealerWon, dealerTenpaiAtDraw: dealerTenpai,
      honba: this.honba, isScheduledLastHand: isLast, currentWind: WINDS[this.windIdx] as Wind,
    });
    this.emit({ type: "hand_settle", decision: decision.type, points: this.points });
    switch (decision.type) {
      case "tobiEnd": return this.finish("tobi");
      case "benchmarkEnd": return this.finish("benchmark");
      case "scheduledEnd": return this.finish("scheduled");
      case "renchan":
        this.honba = decision.honba;
        this.emit({ type: "renchan", honba: this.honba });
        return this.startHand();
      case "enterExtension":
        this.inExtension = true; this.windIdx = WINDS.indexOf(decision.nextWind);
        this.handInWind = 0; this.honba = 0; this.dealer = (this.dealer + 1) % this.seats.length;
        this.emit({ type: "extension", wind: decision.nextWind });
        return this.startHand();
      case "advance":
        this.honba = 0; this.dealer = (this.dealer + 1) % this.seats.length;
        this.handInWind++;
        if (this.handInWind >= this.cfg.players) { this.handInWind = 0; this.windIdx = Math.min(3, this.windIdx + 1); }
        return this.startHand();
    }
  }
  private finish(reason: string) {
    this.finished = true; this.phase = "over"; this.endReason = reason;
    if (this.turnTimer) clearTimeout(this.turnTimer);
    if (this.claimTimer) clearTimeout(this.claimTimer);
    const order = this.points.map((p, i) => ({ seat: i, points: p })).sort((a, b) => b.points - a.points);
    this.emit({ type: "match_settle", reason, ranking: order, points: this.points });
    this.onFinish(this);
  }
  placements(): { seat: number; points: number; placement: number }[] {
    return this.points.map((p, i) => ({ seat: i, points: p }))
      .sort((a, b) => b.points - a.points).map((r, i) => ({ ...r, placement: i + 1 }));
  }
  dispose() { if (this.turnTimer) clearTimeout(this.turnTimer); if (this.claimTimer) clearTimeout(this.claimTimer); }
}
