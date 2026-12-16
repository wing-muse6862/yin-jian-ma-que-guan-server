/**
 * 陰間麻雀館後端 v1：HTTP API + WebSocket 權威牌局。
 * 真人聯機：配對佇列／私人房唔填電腦；電腦玩家只限 App 新手練習（本地）。
 * 經濟全部伺服器結算入帳本，客戶端改唔到。
 */
import * as http from "http";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "crypto";
import { WebSocketServer, WebSocket } from "ws";
import { Db } from "./db";
import { Match, type MatchConfig } from "./game";
import { PLACEMENT_REWARD, TRIAL, rankPointsDelta, type RankFlower } from "../../../packages/engine/src/index";

const PORT = Number(process.env.PORT ?? 8787);
const DB_FILE = process.env.DB_FILE ?? "./data/yinjian.db";
const JWT_SECRET = process.env.JWT_SECRET ?? "dev-only-change-me";
const TURN_SECONDS = Number(process.env.TURN_SECONDS ?? 30);
const CLAIM_SECONDS = Number(process.env.CLAIM_SECONDS ?? 8);
if (process.env.NODE_ENV === "production" && JWT_SECRET === "dev-only-change-me")
  throw new Error("生產環境必須設定 JWT_SECRET");

const db = new Db(DB_FILE);
const now = () => Date.now();
const uid = () => randomBytes(12).toString("hex");
const hashId = (kind: string, v: string) => createHash("sha256").update(`${kind}:${v.trim().toLowerCase()}`).digest("hex");

/* ---------- JWT（HS256，手寫避免額外依賴） ---------- */
const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
function signJwt(userId: string): string {
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ sub: userId, exp: Math.floor(now() / 1000) + 30 * 86400 });
  const sig = createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}
function verifyJwt(token: string): string | null {
  const [head, body, sig] = token.split("."); if (!head || !body || !sig) return null;
  const expect = createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  if (sig.length !== expect.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try { const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > now() / 1000 ? p.sub : null; } catch { return null; }
}

/* ---------- 帳戶 ---------- */
function profileOf(userId: string) {
  const u = db.get("SELECT * FROM users WHERE id=?", userId);
  const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId);
  if (!u || !p) return null;
  const inv = db.all("SELECT item_id,qty FROM inventory WHERE user_id=? AND qty>0", userId);
  const warnings = db.all("SELECT id,level,reason,created_at FROM warnings WHERE user_id=? ORDER BY created_at DESC", userId);
  return { id: u.id, name: u.display_name, status: u.status,
    rankFlower: p.rank_flower, rankPoints: p.rank_points,
    lifetimePoints: p.lifetime_points, spendablePoints: p.spendable_points,
    marketPoints: p.market_points, trialTitle: p.trial_title, trialPoints: p.trial_points,
    trialEndsAt: p.trial_ends_at, graduated: !!p.graduated, rankedMatches: p.ranked_matches,
    queueDays: p.queue_days, queuePosition: p.queue_position,
    vipTier: p.vip_until && p.vip_until > now() ? p.vip_tier : null, vipUntil: p.vip_until,
    jadeBadge: !!p.jade_badge, menggongBadge: !!p.menggong_badge,
    checkinBadge: !!p.checkin_badge, footprintBadge: !!p.footprint_badge,
    checkin: (() => { const c = db.get("SELECT nickname,preference,code,status,created_at,stamped_at,certified_at FROM bridge_checkins WHERE user_id=? ORDER BY created_at DESC LIMIT 1", userId);
      return c ? { nickname: c.nickname, preference: c.preference, code: c.code, status: c.status } : null; })(),
    inventory: inv, warnings };
}
function ledger(userId: string, currency: string, delta: number, reason: string, ref = "") {
  db.run("INSERT INTO ledger(user_id,currency,delta,reason,ref,created_at) VALUES(?,?,?,?,?,?)",
    userId, currency, delta, reason, ref, now());
}
function adjust(userId: string, col: string, delta: number, reason: string, ref = "") {
  db.run(`UPDATE profiles SET ${col}=${col}+? WHERE user_id=?`, delta, userId);
  ledger(userId, col, delta, reason, ref);
}
function addItem(userId: string, itemId: string, qty: number) {
  db.run(`INSERT INTO inventory(user_id,item_id,qty) VALUES(?,?,?)
          ON CONFLICT(user_id,item_id) DO UPDATE SET qty=qty+excluded.qty`, userId, itemId, qty);
}
function itemQty(userId: string, itemId: string): number {
  return db.get("SELECT qty FROM inventory WHERE user_id=? AND item_id=?", userId, itemId)?.qty ?? 0;
}
function createUser(name: string): string {
  const id = uid(); const t = now();
  db.tx(() => {
    db.run("INSERT INTO users(id,display_name,created_at) VALUES(?,?,?)", id, name, t);
    db.run(`INSERT INTO profiles(user_id,trial_started_at,trial_ends_at) VALUES(?,?,?)`,
      id, t, t + TRIAL.days * 86400000);
    // 新手禮包材料（可即試以物易物）
    addItem(id, "petal", 3); addItem(id, "sprout", 2); addItem(id, "fuqian", 1);
  });
  return id;
}
function identityBanned(kind: string, value: string): boolean {
  const r = db.get("SELECT banned FROM identities WHERE kind=? AND identifier_hash=?", kind, hashId(kind, value));
  return !!r?.banned;
}

/* ---------- 市集目錄（NPC 攤主看守，伺服器存貨） ---------- */
const CATALOG: Record<string, { name: string; npc: string; reward: number; wallet: number;
  barter?: { itemId: string; qty: number } }> = {
  mengpo: { name: "孟婆湯", npc: "孟婆", reward: 30, wallet: 300, barter: { itemId: "petal", qty: 2 } },
  higancake: { name: "彼岸花糕", npc: "彼岸花守夜陰差", reward: 25, wallet: 250, barter: { itemId: "petal", qty: 1 } },
  sprouttea: { name: "石蒜芽茶", npc: "石蒜精靈", reward: 20, wallet: 200, barter: { itemId: "sprout", qty: 1 } },
  cactusjuice: { name: "小仙人掌果汁", npc: "小仙人掌果精靈", reward: 25, wallet: 250, barter: { itemId: "sprout", qty: 2 } },
  fucake: { name: "土地公婆福餅", npc: "土地公婆", reward: 15, wallet: 150, barter: { itemId: "fuqian", qty: 1 } },
  tangyuan: { name: "黑白無常雙色湯圓", npc: "黑白無常", reward: 35, wallet: 350, barter: { itemId: "petal", qty: 2 } },
  lantern: { name: "彼岸花燈籠", npc: "牛頭", reward: 120, wallet: 1200, barter: { itemId: "petal", qty: 5 } },
  sachet: { name: "罌粟香囊", npc: "馬面", reward: 80, wallet: 800, barter: { itemId: "sprout", qty: 3 } },
  orchid: { name: "水晶蘭擺設", npc: "水晶蘭陰差", reward: 150, wallet: 1500, barter: { itemId: "fuqian", qty: 2 } },
  tileback: { name: "曼陀羅牌背", npc: "牛頭馬面工坊", reward: 200, wallet: 2000, barter: { itemId: "petal", qty: 8 } },
  pendant: { name: "紅中掛飾", npc: "陰差巡市官", reward: 90, wallet: 900, barter: { itemId: "sprout", qty: 2 } },
  cactuspot: { name: "小仙人掌果盆栽", npc: "小仙人掌果精靈", reward: 60, wallet: 600, barter: { itemId: "petal", qty: 2 } },
};
for (const id of Object.keys(CATALOG))
  db.run("INSERT OR IGNORE INTO market_stock(item_id,stock) VALUES(?,20)", id);
const GUARD_NPCS = ["陰差阿巡", "牛頭", "馬面", "石蒜精靈"];
function vipOf(userId: string): string | null {
  const p = db.get("SELECT vip_tier,vip_until FROM profiles WHERE user_id=?", userId);
  return p?.vip_until && p.vip_until > now() ? p.vip_tier : null;
}
const marketFeeRate = (u: string) => vipOf(u) === "crown" ? 0 : vipOf(u) === "black" ? 0.01 : vipOf(u) === "white" ? 0.03 : 0.05;
const guardFee = (u: string) => vipOf(u) === "crown" ? 0 : vipOf(u) === "black" ? 3 : vipOf(u) === "white" ? 7 : 10;


/* ---------- 福廟灣五廟＋觀音樓（土地公婆看管全灣）：祈福API入帳本 ----------
   天后廟／財神廟／車公廟／黃大仙廟／月老廟（長壽橋、月老像；月老、壽星公、麻姑仙子、彌勒佛）／觀音樓（主祀觀音菩薩，偏殿金花娘娘、天后娘娘天上聖母）；上香積分/點數/易物供品、每日籤收藏。
   祈福純收藏祝福，唔影響牌局公平、唔改牌、唔賣段位分。 */
const TEMPLES: Record<string, { name: string; fortuneName: string; deity: string; fortunes: string[] }> = {
  tianhou: { name: "天后廟", fortuneName: "平安籤", deity: "天后娘娘", fortunes: [
    "上籤：海不揚波，平安順遂，今日宜靜心。","中籤：微風細浪，穩守為上，唔好貪攻。",
    "上籤：燈塔長明，迷路有人引，朋友可信。","中籤：潮退見石，睇清先行，步步為營。",
    "上籤：順風順水，心安即福。","中籤：雲開見月，煩惱慢慢散。"] },
  caishen: { name: "財神廟", fortuneName: "財運籤", deity: "天官五路武財神", fortunes: [
    "上籤：五路通財，正財穩進，宜守誠信。","中籤：小財細水，積少成多，唔好投機。",
    "上籤：文昌照命，學多啲牌理，財隨智嚟。","中籤：庫銀要清，帳目分明先聚財。",
    "上籤：貴人扶持，朋友邀請有福。","中籤：財不入急門，慢慢嚟，唔好刷分。"] },
  chegong: { name: "車公廟", fortuneName: "車公籤", deity: "車公・車大元帥", fortunes: [
    "上籤：風車順轉，時來運轉，宜主動。","中籤：風向未定，睇定先打，唔好亂衝。",
    "上籤：車輪滾滾，前路暢通。","中籤：轉彎要慢，急就出錯。",
    "上籤：東風送暖，好事近。","中籤：守得雲開，耐心等機會。"] },
  huangdaxian: { name: "黃大仙廟", fortuneName: "黃大仙籤", deity: "赤松黃大仙・黃初平", fortunes: [
    "上籤：松柏長青，心寬體健，宜休息。","中籤：小恙宜養，早瞓少熬夜打牌。",
    "上籤：仙人指路，難題有解。","中籤：靜心調息，唔好動氣。",
    "上籤：藥到病除，心情舒暢。","中籤：求人不如求己，腳踏實地。"] },
  yuelao: { name: "月老廟", fortuneName: "姻緣籤", deity: "月老", fortunes: [
    "上籤：紅線有緣，真誠相待，珍惜眼前人。","中籤：緣分未到唔強求，先照顧好自己。",
    "上籤：長壽橋上步步穩，陪伴最長久。","中籤：和氣生緣，少啲執著，多啲包容。",
    "上籤：月老牽線，朋友家人和睦，喜事近。","中籤：慢慢嚟，緣分要時間，唔好心急。"] },
  guanyinlou: { name: "觀音樓", fortuneName: "慈悲籤", deity: "觀音菩薩", fortunes: [
    "上籤：蓮開清淨，心安自在，宜善待他人。","中籤：放下執著，煩惱自輕，慢慢嚟。",
    "上籤：金花盛放，家人和睦，孩童平安。","中籤：風浪漸平，出入小心，平安是福。",
    "上籤：慈悲有光，難題有解，貴人相助。","中籤：心誠則靈，照顧身體，唔好熬夜。"] },
  yanwangpiandian: { name: "閻王殿偏殿", fortuneName: "城隍籤", deity: "城隍", fortunes: [
    "上籤：城隍護城，秩序井然，行事光明。","中籤：功過簿前，守規矩先有福。",
    "上籤：包公明鏡，是非分明，冤屈得伸。","中籤：證據要清，申訴唔好心急。",
    "上籤：海龍王布雨，甘霖滋潤，好事將至。","中籤：水路平安，慢行穩守，唔好貪快。"] },
};
const YUELAO_SPECIALS: Record<string, { item: string; message: string }> = {
  "longevity-bridge": { item: "longevitybadge", message: "🌉 長壽橋行完九步！壽星公：「步步穩，心安長壽。」長壽橋行者徽記已入收藏（伺服器已記錄）。" },
  "red-thread": { item: "redthread", message: "🧵 拜過月老像，月老為你繫上紅線：「緣分唔強求，真誠最長久。」月老紅線已入收藏（伺服器已記錄）。" },
  "magu-peach": { item: "magupeach", message: "🍑 麻姑仙子獻上壽桃：「願你同家人朋友和睦相伴，歲歲平安。」麻姑獻壽桃已入收藏（伺服器已記錄）。" },
  "maitreya-blessing": { item: "joyblessing", message: "😊 彌勒佛歡喜祝福：「笑口常開，包容多啲，煩惱自散。」歡喜祝福已入收藏（伺服器已記錄）。" },
};
const GUANYINLOU_SPECIALS: Record<string, { item: string; message: string }> = {
  "guanyin-lotus": { item: "guanyinlotus", message: "🪷 主殿觀音菩薩慈悲祝福：「放下執著，善待自己同身邊人。」觀音蓮花祝福已入收藏（伺服器已記錄）。" },
  "jinhua-blessing": { item: "jinhuaflower", message: "🌼 偏殿金花娘娘祝福：「花開有時，孩童平安；祈福之外，記得照顧身體同家人。」金花祝福已入收藏（伺服器已記錄）。" },
  "tianhou-pingfu": { item: "tianhoupingfu", message: "🌊 偏殿天后娘娘（天上聖母）平安祝福：「出入平安，家人安好。」天后平安符已入收藏（伺服器已記錄）。" },
};
const YANWANGPIANDIAN_SPECIALS: Record<string, { item: string; message: string }> = {
  "chenghuang-seal": { item: "chenghuangseal", message: "🏯 偏殿主祀城隍祝福：「城池有守，功過有簿；行得正，坐得正。」城隍印記已入收藏（伺服器已記錄）。" },
  "baogong-mirror": { item: "baogongmirror", message: "⚖️ 包公明鏡祝福：「是非曲直，證據說話。」包公明鏡已入收藏（伺服器已記錄）。" },
  "hailongwang-rain": { item: "hailongwangrain", message: "🐉 海龍王甘霖祝福：「甘霖普降，心田滋潤。」海龍王甘霖符已入收藏（伺服器已記錄）。" },
};
const TEMPLE_INCENSE = { reward: 10, wallet: 100, barterItem: "fuqian", barterQty: 1 };
function templeFortune(templeId: string, dayKey: string): string {
  const t = TEMPLES[templeId]; let h = 0; const seed = templeId + dayKey;
  for (let i = 0; i < seed.length; i++) h = (h * 31 + seed.charCodeAt(i)) >>> 0;
  return t.fortunes[h % t.fortunes.length];
}

/* 每次更新線上停伺服30分鐘：MAINTENANCE_UNTIL=ISO時間；期間除 health 外 API/WS 回503。 */
function maintenanceUntil(): number { const v = process.env.MAINTENANCE_UNTIL; const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : 0; }
function maintenanceActive(): boolean { return maintenanceUntil() > Date.now(); }
function maintenanceInfo() { return { enabled: maintenanceActive(), minutes: 30, until: maintenanceActive() ? new Date(maintenanceUntil()).toISOString() : null }; }

/* ---------- HTTP API ---------- */
type Ctx = { userId: string; body: any };
const routes: Record<string, (c: Ctx) => any> = {
  "GET /health": () => ({ ok: !maintenanceActive(), service: "yin-jian-ma-que-guan", version: "0.8.0", time: now(), maintenance: maintenanceInfo(), permanentWebUrl: "https://yin-jian-ma-que-guan.pages.dev/", permanentApkUrl: "https://yin-jian-ma-que-guan.pages.dev/downloads/yin-jian-ma-que-guan-latest.apk" }),
  "POST /api/auth/guest": ({ body }) => {
    const deviceId = String(body.deviceId ?? ""); if (!deviceId) throw err(400, "欠 deviceId");
    if (identityBanned("device", deviceId)) throw err(403, "此裝置已被封禁");
    const h = hashId("device", deviceId);
    const found = db.get("SELECT user_id FROM identities WHERE kind='device' AND identifier_hash=?", h);
    let userId = found?.user_id;
    if (!userId) {
      userId = createUser(String(body.name ?? "遊魂玩家").slice(0, 20));
      db.run("INSERT INTO identities(id,user_id,kind,identifier_hash) VALUES(?,?,?,?)", uid(), userId, "device", h);
      if (body.inviteCode) redeemInvite(userId, String(body.inviteCode));
    }
    const u = db.get("SELECT status FROM users WHERE id=?", userId);
    if (u?.status === "banned") throw err(403, "帳戶已被封禁");
    return { token: signJwt(userId), profile: profileOf(userId) };
  },
  "POST /api/auth/bind": ({ userId, body }) => { // phone/email/apple/google 綁定（驗證碼流程預留）
    const kind = String(body.kind ?? ""); const value = String(body.value ?? "");
    if (!["phone", "email", "apple", "google"].includes(kind) || !value) throw err(400, "綁定資料唔啱");
    if (identityBanned(kind, value)) throw err(403, "此身份已被封禁，唔可以用其他綁定方法開新號");
    const h = hashId(kind, value);
    const found = db.get("SELECT user_id FROM identities WHERE kind=? AND identifier_hash=?", kind, h);
    if (found && found.user_id !== userId) throw err(409, "此身份已綁定其他帳戶");
    if (!found) db.run("INSERT INTO identities(id,user_id,kind,identifier_hash) VALUES(?,?,?,?)", uid(), userId, kind, h);
    return { ok: true, kind };
  },
  "GET /api/profile": ({ userId }) => profileOf(userId),
  "GET /api/ledger": ({ userId }) =>
    db.all("SELECT currency,delta,reason,ref,created_at FROM ledger WHERE user_id=? ORDER BY id DESC LIMIT 50", userId),
  "GET /api/market/catalog": () => Object.entries(CATALOG).map(([id, it]) => ({
    id, ...it, stock: db.get("SELECT stock FROM market_stock WHERE item_id=?", id)?.stock ?? 0 })),
  "POST /api/market/buy": ({ userId, body }) => {
    const item = CATALOG[body.itemId]; if (!item) throw err(404, "冇呢件貨");
    const method = body.method as string;
    return db.tx(() => {
      const stock = db.get("SELECT stock FROM market_stock WHERE item_id=?", body.itemId)?.stock ?? 0;
      if (stock <= 0) throw err(409, `${item.npc}話賣晒，補貨中`);
      const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
      if (method === "reward") {
        if (p.spendable_points < item.reward) throw err(402, "可用積分唔夠");
        adjust(userId, "spendable_points", -item.reward, `market:${body.itemId}`);
      } else if (method === "wallet") {
        if (p.market_points < item.wallet) throw err(402, "市集點數唔夠");
        adjust(userId, "market_points", -item.wallet, `market:${body.itemId}`);
      } else if (method === "barter") {
        if (!item.barter) throw err(400, "呢件唔接受易物");
        if (itemQty(userId, item.barter.itemId) < item.barter.qty) throw err(402, "易物材料唔夠");
        addItem(userId, item.barter.itemId, -item.barter.qty);
      } else throw err(400, "付款方式唔啱");
      db.run("UPDATE market_stock SET stock=stock-1 WHERE item_id=?", body.itemId);
      addItem(userId, body.itemId, 1);
      db.run("INSERT INTO market_tx(user_id,kind,item_id,detail,created_at) VALUES(?,?,?,?,?)",
        userId, "buy", body.itemId, method, now());
      return { ok: true, item: item.name, npc: item.npc, profile: profileOf(userId) };
    });
  },
  "POST /api/market/list": ({ userId, body }) => {
    const price = Math.floor(Number(body.price));
    if (!CATALOG[body.itemId] && itemQty(userId, body.itemId) <= 0) throw err(400, "物品唔啱");
    if (!(price > 0)) throw err(400, "標價唔啱");
    const ref = CATALOG[body.itemId]?.wallet;
    if (ref && (price > ref * 3 || price < ref * 0.2)) { // NPC 攔截異常標價
      addWarning(userId, 1, "market_price_anomaly");
      throw err(422, "陰差巡市官攔截：標價偏離市價太多，已報風紀");
    }
    return db.tx(() => {
      if (itemQty(userId, body.itemId) <= 0) throw err(402, "庫存冇呢件");
      addItem(userId, body.itemId, -1);
      const id = uid();
      db.run("INSERT INTO listings(id,seller_id,item_id,price,created_at) VALUES(?,?,?,?,?)",
        id, userId, body.itemId, price, now());
      return { ok: true, listingId: id };
    });
  },
  "GET /api/market/listings": () =>
    db.all("SELECT id,seller_id,item_id,price,guard_npc FROM listings WHERE status='open' ORDER BY created_at DESC LIMIT 100"),
  "POST /api/market/listings/buy": ({ userId, body }) => db.tx(() => {
    const l = db.get("SELECT * FROM listings WHERE id=? AND status='open'", body.listingId);
    if (!l) throw err(404, "攤位已售出／下架");
    if (l.seller_id === userId) throw err(400, "唔可以買自己嘅貨");
    const p = db.get("SELECT market_points FROM profiles WHERE user_id=?", userId)!;
    if (p.market_points < l.price) throw err(402, "市集點數唔夠");
    const fee = Math.ceil(l.price * marketFeeRate(userId));
    adjust(userId, "market_points", -l.price, "listing_buy", l.id);
    adjust(l.seller_id, "market_points", l.price - fee, "listing_sell", l.id);
    addItem(userId, l.item_id, 1);
    db.run("UPDATE listings SET status='sold' WHERE id=?", l.id);
    return { ok: true, fee, profile: profileOf(userId) };
  }),
  "POST /api/market/listings/guard": ({ userId, body }) => db.tx(() => {
    const l = db.get("SELECT * FROM listings WHERE id=? AND seller_id=? AND status='open'", body.listingId, userId);
    if (!l) throw err(404, "搵唔到你嘅攤位");
    if (l.guard_npc) throw err(409, "已有NPC看守");
    const fee = guardFee(userId);
    const p = db.get("SELECT spendable_points FROM profiles WHERE user_id=?", userId)!;
    if (p.spendable_points < fee) throw err(402, "可用積分唔夠交看守費");
    adjust(userId, "spendable_points", -fee, "npc_guard", l.id);
    const npc = GUARD_NPCS[Math.floor(Math.random() * GUARD_NPCS.length)];
    db.run("UPDATE listings SET guard_npc=? WHERE id=?", npc, l.id);
    scheduleGuardSale(l.id); // NPC 代管：離線都成交（系統買家到訪）
    return { ok: true, guardNpc: npc, fee };
  }),
  "POST /api/vip/buy": ({ userId, body }) => {
    const tier = body.tier === "crown" ? "crown" : body.tier === "black" ? "black" : "white";
    const price = tier === "crown" ? 600 : tier === "black" ? 300 : 120;
    const rank: Record<string, number> = { white: 1, black: 2, crown: 3 };
    return db.tx(() => {
      const cur = vipOf(userId);
      if (cur && rank[cur] > rank[tier]) throw err(409, "已經係更高級VIP，唔使降級");
      const cost = cur === "white" && tier === "black" ? 180 : cur === "white" && tier === "crown" ? 480 : cur === "black" && tier === "crown" ? 300 : price;
      if (cur === tier) throw err(409, "已經係呢級VIP");
      const p = db.get("SELECT spendable_points FROM profiles WHERE user_id=?", userId)!;
      if (p.spendable_points < cost) throw err(402, "可用積分唔夠開VIP");
      adjust(userId, "spendable_points", -cost, `vip:${tier}`);
      db.run("UPDATE profiles SET vip_tier=?,vip_until=? WHERE user_id=?", tier, now() + 30 * 86400000, userId);
      return { ok: true, tier, cost, profile: profileOf(userId) };
    });
  },
  "POST /api/reincarnation/apply": ({ userId, body }) => {
    const NPCS: Record<string, { cost: number; days: number }> = {
      bridge: { cost: 100, days: 7 }, white: { cost: 200, days: 20 }, black: { cost: 500, days: 60 } };
    const npc = NPCS[body.npc]; if (!npc) throw err(400, "NPC唔啱");
    return db.tx(() => {
      const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
      const formal = db.get("SELECT COUNT(*) c FROM warnings WHERE user_id=? AND level>=2", userId)!.c;
      if (body.npc === "black" && formal > 0) throw err(403, "黑無常：有正式警告記錄，唔受理");
      let cost = npc.cost;
      if (body.npc === "white" && formal === 0) cost = Math.floor(cost * 0.9);
      if (p.spendable_points < cost) throw err(402, "可用積分唔夠");
      if (p.queue_days - npc.days < 30) throw err(409, "等候期最低保留30日");
      const today = db.get("SELECT COUNT(*) c FROM reincarnation_apps WHERE user_id=? AND created_at>?",
        userId, now() - 86400000)!.c;
      if (today >= (vipOf(userId) === "crown" ? 12 : vipOf(userId) === "black" ? 8 : vipOf(userId) === "white" ? 5 : 3))
        throw err(429, "今日申請次數已滿");
      adjust(userId, "spendable_points", -cost, `reincarnation:${body.npc}`);
      const advance = npc.days * 53;
      db.run("UPDATE profiles SET queue_days=queue_days-?,queue_position=MAX(1,queue_position-?) WHERE user_id=?",
        npc.days, advance, userId);
      const id = `DF-${new Date().getFullYear()}-${String(Math.floor(Math.random() * 9000) + 1000)}`;
      db.run("INSERT INTO reincarnation_apps(id,user_id,npc,cost,days,created_at) VALUES(?,?,?,?,?,?)",
        id, userId, body.npc, cost, npc.days, now());
      return { ok: true, receipt: id, cost, days: npc.days, profile: profileOf(userId) };
    });
  },
  "POST /api/jade-bridge/claim": ({ userId }) => {
    const d = new Date(); const week = `${d.getUTCFullYear()}-W${Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)}`;
    return db.tx(() => {
      const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
      if (p.jade_week === week) throw err(409, "本週玉石河橋獎勵已領");
      db.run("UPDATE profiles SET jade_week=?,jade_badge=1,queue_days=MAX(30,queue_days-3) WHERE user_id=?", week, userId);
      addItem(userId, "jadebadge", 1);
      return { ok: true, days: 3, profile: profileOf(userId) };
    });
  },
  // 孟公玉石橋（孟婆橋後第二段）：漢白玉／黃玉，四段教誨；
  // 完成每週一次等候-2日＋腳踏實地徽記，伺服器把關防重領，唔影響牌局。
  "POST /api/menggong-jade-bridge/claim": ({ userId }) => {
    const d = new Date(); const week = `${d.getUTCFullYear()}-W${Math.ceil(((d.getTime() - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000 + 1) / 7)}`;
    return db.tx(() => {
      const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
      if (p.menggong_week === week) throw err(409, "本週孟公玉石橋獎勵已領");
      const cut = Math.max(0, Math.min(2, p.queue_days - 30));
      db.run(`UPDATE profiles SET menggong_week=?,menggong_badge=1,
              queue_days=queue_days-?,queue_position=MAX(1,queue_position-?) WHERE user_id=?`,
        week, cut, cut * 53, userId);
      ledger(userId, "queue_days", -cut, "menggong_jade_bridge", week);
      addItem(userId, "groundedbadge", 1); // 腳踏實地徽記入庫存
      return { ok: true, days: cut, badge: "groundedbadge", profile: profileOf(userId) };
    });
  },

  /* 奈何橋入口報到機站：輸入暱稱＋模式偏好（唔收集敏感資料）攞飛，
     飛上隨機組合碼（英文字母數字混合，唔係密碼）→報到窗口陰差核對蓋印
     →白度母／綠度母黑竹炭牆紅硃砂手印→黑鑽碳地板左右腳紅硃砂腳印
     （留完手印留腳印，表誠意、忠信）→雙認證完成先解鎖奈何橋考驗。
     組合碼唯一、防重用：只屬發飛帳戶，認證後唔可以再用嚟領徽記。 */
  "GET /api/bridge-checkin/status": ({ userId }) => {
    const c = db.get("SELECT nickname,preference,code,status FROM bridge_checkins WHERE user_id=? ORDER BY created_at DESC LIMIT 1", userId);
    return { checkin: c ?? null, profile: profileOf(userId) };
  },
  "POST /api/bridge-checkin/ticket": ({ userId, body }) => {
    const nickname = String(body.nickname ?? "").trim().slice(0, 16);
    const preference = String(body.preference ?? "");
    if (!nickname) throw err(400, "請輸入暱稱（唔好填真名、電話等敏感資料）");
    if (!["hk", "gd", "jp", "tw"].includes(preference)) throw err(400, "模式偏好要揀港麻／廣麻／日麻／台麻");
    return db.tx(() => {
      const existing = db.get("SELECT * FROM bridge_checkins WHERE user_id=? ORDER BY created_at DESC LIMIT 1", userId);
      if (existing) return { ok: true, reused: true, ticket: { nickname: existing.nickname, preference: existing.preference, code: existing.code, status: existing.status }, profile: profileOf(userId) };
      const alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 避開易混淆 I/L/O/0/1
      let code = "";
      for (let attempt = 0; attempt < 20 && !code; attempt++) {
        const bytes = randomBytes(8);
        const raw = Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
        const candidate = `${raw.slice(0, 4)}-${raw.slice(4)}`;
        if (!db.get("SELECT id FROM bridge_checkins WHERE code=?", candidate)) code = candidate;
      }
      if (!code) throw err(500, "組合碼生成失敗，請再試");
      db.run("INSERT INTO bridge_checkins(id,user_id,nickname,preference,code,status,created_at) VALUES(?,?,?,?,?,'issued',?)",
        uid(), userId, nickname, preference, code, now());
      ledger(userId, "checkin", 0, "bridge_checkin_ticket", code);
      return { ok: true, ticket: { nickname, preference, code, status: "issued" },
        note: "組合碼只係報到飛號碼，唔係密碼，唔好當登入憑證用。", profile: profileOf(userId) };
    });
  },
  "POST /api/bridge-checkin/stamp": ({ userId, body }) => {
    const code = String(body.code ?? "").trim().toUpperCase();
    return db.tx(() => {
      const c = db.get("SELECT * FROM bridge_checkins WHERE code=?", code);
      if (!c) throw err(404, "報到窗口：查唔到呢張飛嘅組合碼");
      if (c.user_id !== userId) throw err(403, "報到窗口：呢張飛唔屬於你嘅帳戶，唔可以代用");
      if (c.status === "issued") {
        db.run("UPDATE bridge_checkins SET status='stamped',stamped_at=? WHERE id=?", now(), c.id);
        ledger(userId, "checkin", 0, "bridge_checkin_stamp", code);
      }
      const cur = db.get("SELECT nickname,preference,code,status FROM bridge_checkins WHERE id=?", c.id);
      return { ok: true, ticket: cur, message: "陰差窗口已核對組合碼，蓋上報到印章。下一步去黑竹炭牆打紅硃砂手印。", profile: profileOf(userId) };
    });
  },
  "POST /api/bridge-checkin/handprint": ({ userId, body }) => {
    const code = String(body.code ?? "").trim().toUpperCase();
    return db.tx(() => {
      const c = db.get("SELECT * FROM bridge_checkins WHERE code=?", code);
      if (!c) throw err(404, "查唔到呢張飛嘅組合碼");
      if (c.user_id !== userId) throw err(403, "呢張飛唔屬於你嘅帳戶，手印認證唔可以代用");
      if (c.status === "issued") throw err(409, "未去報到窗口蓋印，未可以打手印認證");
      if (c.status === "handprinted" || c.status === "certified")
        return { ok: true, alreadyCertified: true, ticket: { nickname: c.nickname, preference: c.preference, code: c.code, status: c.status },
          message: c.status === "certified" ? "手印同腳印雙認證已完成，組合碼唔可以重用領徽記。奈何橋考驗已解鎖。" : "手印已認證，組合碼唔可以重用領徽記。下一步去黑鑽碳地板留左右腳印。", profile: profileOf(userId) };
      db.run("UPDATE bridge_checkins SET status='handprinted',handprinted_at=? WHERE id=?", now(), c.id);
      db.run("UPDATE profiles SET checkin_badge=1 WHERE user_id=?", userId);
      if (itemQty(userId, "checkinbadge") === 0) addItem(userId, "checkinbadge", 1);
      ledger(userId, "checkin", 0, "bridge_checkin_handprint", code);
      return { ok: true, badge: "checkinbadge",
        ticket: { nickname: c.nickname, preference: c.preference, code: c.code, status: "handprinted" },
        message: "白度母、綠度母祝福：紅硃砂手印已留喺黑竹炭牆。留完手印留腳印，表誠意、忠信——下一步去黑鑽碳地板，先左腳、後右腳印紅硃砂腳印。",
        profile: profileOf(userId) };
    });
  },
  "POST /api/bridge-checkin/footprint": ({ userId, body }) => {
    const code = String(body.code ?? "").trim().toUpperCase();
    const foot = String(body.foot ?? "");
    if (!["left", "right"].includes(foot)) throw err(400, "腳印要揀左腳或者右腳");
    return db.tx(() => {
      const c = db.get("SELECT * FROM bridge_checkins WHERE code=?", code);
      if (!c) throw err(404, "查唔到呢張飛嘅組合碼");
      if (c.user_id !== userId) throw err(403, "呢張飛唔屬於你嘅帳戶，腳印認證唔可以代用");
      if (c.status === "issued" || c.status === "stamped")
        throw err(409, "未完成報到蓋印同黑竹炭牆手印，未可以去黑鑽碳地板留腳印");
      if (c.status === "certified")
        return { ok: true, alreadyCertified: true, complete: true,
          ticket: { nickname: c.nickname, preference: c.preference, code: c.code, status: c.status },
          message: "左右腳印雙認證已完成，組合碼唔可以重用領徽記。奈何橋考驗已解鎖。", profile: profileOf(userId) };
      if (foot === "right" && !c.left_foot_at)
        throw err(409, "留腳印要先左腳、後右腳，步步踏實，唔可以跳步");
      if (foot === "left" && c.left_foot_at)
        return { ok: true, alreadyCertified: true, complete: false, foot,
          ticket: { nickname: c.nickname, preference: c.preference, code: c.code, status: c.status },
          message: "左腳印已留，唔可以重用。下一步留右腳印。", profile: profileOf(userId) };
      if (foot === "left") {
        db.run("UPDATE bridge_checkins SET left_foot_at=? WHERE id=?", now(), c.id);
        ledger(userId, "checkin", 0, "bridge_checkin_footprint_left", code);
        return { ok: true, complete: false, foot,
          ticket: { nickname: c.nickname, preference: c.preference, code: c.code, status: "handprinted" },
          message: "🤍 白度母祝福：左腳紅硃砂腳印已印喺黑鑽碳地板。誠意已表一半，再留右腳印表忠信。", profile: profileOf(userId) };
      }
      db.run("UPDATE bridge_checkins SET right_foot_at=?,footprint_at=?,status='certified',certified_at=? WHERE id=?", now(), now(), now(), c.id);
      db.run("UPDATE profiles SET footprint_badge=1 WHERE user_id=?", userId);
      if (itemQty(userId, "footprintbadge") === 0) addItem(userId, "footprintbadge", 1);
      if (itemQty(userId, "dualprintbadge") === 0) addItem(userId, "dualprintbadge", 1);
      ledger(userId, "checkin", 0, "bridge_checkin_footprint_right", code);
      return { ok: true, complete: true, foot, badge: "footprintbadge", dualBadge: "dualprintbadge",
        ticket: { nickname: c.nickname, preference: c.preference, code: c.code, status: "certified" },
        message: "💚 綠度母祝福：右腳印完成。留完手印留腳印，誠意、忠信雙認證完成，奈何橋考驗解鎖。",
        profile: profileOf(userId) };
    });
  },
  "POST /api/invites/create": ({ userId }) => {
    const p = db.get("SELECT graduated FROM profiles WHERE user_id=?", userId)!;
    if (p.graduated) throw err(403, "畢業後唔可以再邀請");
    const count = db.get("SELECT COUNT(*) c FROM invites WHERE inviter_id=?", userId)!.c;
    if (count >= 5) throw err(409, "試用期最多5個邀請碼");
    const code = randomBytes(4).toString("hex").toUpperCase();
    db.run("INSERT INTO invites(code,inviter_id,created_at,expires_at) VALUES(?,?,?,?)",
      code, userId, now(), now() + 7 * 86400000);
    return { code, expiresAt: now() + 7 * 86400000 };
  },
  "GET /api/discipline": ({ userId }) => ({
    warnings: db.all("SELECT id,level,reason,created_at FROM warnings WHERE user_id=? ORDER BY created_at DESC", userId),
    appeals: db.all("SELECT id,status,text,created_at FROM appeals WHERE user_id=? ORDER BY created_at DESC", userId),
  }),
  "POST /api/discipline/appeal": ({ userId, body }) => {
    const id = uid();
    db.run("INSERT INTO appeals(id,user_id,text,created_at) VALUES(?,?,?,?)",
      id, userId, String(body.text ?? "").slice(0, 500), now());
    return { ok: true, appealId: id, priority: !!vipOf(userId) };
  },
  "GET /api/temple/catalog": () => Object.entries(TEMPLES).map(([id, t]) => ({
    id, name: t.name, fortuneName: t.fortuneName, deity: t.deity, incense: TEMPLE_INCENSE,
    facilities: id === "yuelao" ? ["長壽橋", "月老像"] : id === "guanyinlou" ? ["主殿", "金花娘娘偏殿", "天后娘娘偏殿"] : id === "yanwangpiandian" ? ["偏殿主祀城隍", "包公供奉位", "海龍王供奉位"] : [],
    location: id === "yanwangpiandian" ? "閻塘街・閻王殿" : "福廟灣",
    deities: id === "yuelao" ? ["月老", "壽星公", "麻姑仙子", "彌勒佛"] : id === "guanyinlou" ? ["觀音菩薩", "金花娘娘", "天后娘娘（天上聖母）"] : id === "yanwangpiandian" ? ["城隍", "包公", "海龍王"] : [t.deity],
    note: id === "yanwangpiandian" ? "牛頭馬面守殿；祈福純收藏，唔影響牌局公平" : "土地公婆看管全灣；祈福純收藏，唔影響牌局公平" })),
  "POST /api/temple/pray": ({ userId, body }) => {
    const temple = TEMPLES[body.temple]; if (!temple) throw err(404, "冇呢間廟");
    const action = String(body.action ?? "");
    if (!["fortune", "incense", "special"].includes(action)) throw err(400, "祈福動作唔啱");
    const dayKey = new Date().toDateString();
    return db.tx(() => {
      let fortune: string | null = null; let cost = 0;
      if (action === "fortune") {
        const done = db.get("SELECT id FROM temple_prayers WHERE user_id=? AND temple=? AND action='fortune' AND day_key=?",
          userId, body.temple, dayKey);
        if (done) throw err(409, `今日${temple.fortuneName}已求，聽日再嚟`);
        fortune = templeFortune(body.temple, dayKey);
        addItem(userId, `qian_${body.temple}`, 1); // 籤文收藏入庫存
      } else if (action === "incense") {
        const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
        if (body.method === "reward") {
          if (p.spendable_points < TEMPLE_INCENSE.reward) throw err(402, "可用積分唔夠上香");
          cost = TEMPLE_INCENSE.reward;
          adjust(userId, "spendable_points", -cost, `temple_incense:${body.temple}`);
        } else if (body.method === "wallet") {
          if (p.market_points < TEMPLE_INCENSE.wallet) throw err(402, "市集點數唔夠上香");
          cost = TEMPLE_INCENSE.wallet;
          adjust(userId, "market_points", -cost, `temple_incense:${body.temple}`);
        } else if (body.method === "barter") {
          if (itemQty(userId, TEMPLE_INCENSE.barterItem) < TEMPLE_INCENSE.barterQty)
            throw err(402, "冇福廟灣福籤做供品");
          addItem(userId, TEMPLE_INCENSE.barterItem, -TEMPLE_INCENSE.barterQty);
        } else throw err(400, "上香付款方式唔啱");
      }
      let specialMessage: string | null = null;
      if (action === "special") {
        const specials = body.temple === "yuelao" ? YUELAO_SPECIALS : body.temple === "guanyinlou" ? GUANYINLOU_SPECIALS : body.temple === "yanwangpiandian" ? YANWANGPIANDIAN_SPECIALS : null;
        if (!specials) throw err(400, "呢間廟冇呢種祝福");
        const special = specials[String(body.method ?? "")];
        if (!special) throw err(400, `${temple.name}祝福種類唔啱`);
        const done = db.get("SELECT id FROM temple_prayers WHERE user_id=? AND temple=? AND action='special' AND method=? AND day_key=?",
          userId, body.temple, body.method, dayKey);
        if (done) throw err(409, `今日呢份${temple.name}祝福已領，聽日再嚟`);
        addItem(userId, special.item, 1);
        specialMessage = `${special.message}純祝福收藏，唔保證姻緣、生育或健康結果，唔代替醫療照護，唔影響牌局。`;
      }
      db.run("INSERT INTO temple_prayers(id,user_id,temple,action,method,cost,fortune,day_key,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        uid(), userId, body.temple, action, body.method ?? null, cost, fortune, dayKey, now());
      const message = action === "fortune"
        ? `🧧 ${temple.name}${temple.fortuneName}：${fortune}（伺服器已入收藏，純祝福唔影響牌局）`
        : action === "incense"
        ? `🪔 ${temple.name}上香完成，${temple.deity}：「心誠則靈，平安是福。」（伺服器已入帳本）`
        : specialMessage ?? `🙏 ${temple.name}祈福完成（伺服器已記錄）。`;
      return { ok: true, temple: body.temple, action, fortune, cost, message, profile: profileOf(userId) };
    });
  },
  "GET /api/temple/collection": ({ userId }) =>
    db.all("SELECT temple,action,fortune,day_key,created_at FROM temple_prayers WHERE user_id=? ORDER BY created_at DESC LIMIT 50", userId),
  "GET /api/leaderboard": () => db.all(
    `SELECT u.display_name name,p.rank_flower,p.rank_points,p.lifetime_points
     FROM profiles p JOIN users u ON u.id=p.user_id WHERE u.status='active'
     ORDER BY p.lifetime_points DESC LIMIT 50`),
};
function err(status: number, message: string) { return Object.assign(new Error(message), { status }); }
function redeemInvite(userId: string, code: string) {
  const inv = db.get("SELECT * FROM invites WHERE code=? AND status='unused'", code.toUpperCase());
  if (!inv || inv.expires_at < now() || inv.inviter_id === userId) return;
  db.tx(() => {
    db.run("UPDATE invites SET status='bound',invitee_id=? WHERE code=?", userId, inv.code);
    db.run("UPDATE profiles SET trial_title='cactusfruit',trial_ends_at=? WHERE user_id=?",
      now() + 180 * 86400000, userId); // 小仙人掌果 180日
  });
}
function addWarning(userId: string, level: number, reason: string) {
  db.run("INSERT INTO warnings(id,user_id,level,reason,created_at) VALUES(?,?,?,?,?)",
    uid(), userId, level, reason, now());
  if (level >= 2) {
    const formal = db.get("SELECT COUNT(*) c FROM warnings WHERE user_id=? AND level>=2 AND created_at>?",
      userId, now() - 90 * 86400000)!.c;
    if (formal > 3) banUser(userId, reason); // 三次正式警告後再犯永久Ban
  }
}
function banUser(userId: string, reason: string) {
  db.tx(() => {
    db.run("UPDATE users SET status='banned' WHERE id=?", userId);
    db.run("UPDATE identities SET banned=1 WHERE user_id=?", userId);
    db.run("INSERT INTO bans(id,user_id,reason,created_at,appeal_deadline) VALUES(?,?,?,?,?)",
      uid(), userId, reason, now(), now() + 14 * 86400000);
  });
  sendTo(userId, { type: "ban_notice", reason });
}
function scheduleGuardSale(listingId: string) {
  setTimeout(() => {
    const l = db.get("SELECT * FROM listings WHERE id=? AND status='open' AND guard_npc IS NOT NULL", listingId);
    if (!l) return;
    db.tx(() => {
      const fee = Math.ceil(l.price * marketFeeRate(l.seller_id));
      adjust(l.seller_id, "market_points", l.price - fee, "npc_guard_sale", l.id);
      db.run("UPDATE listings SET status='sold' WHERE id=?", l.id);
      db.run("INSERT INTO market_tx(user_id,kind,item_id,detail,created_at) VALUES(?,?,?,?,?)",
        l.seller_id, "guard_sale", l.item_id, `${l.guard_npc}代管成交`, now());
    });
    sendTo(l.seller_id, { type: "guard_report", listingId, itemId: l.item_id, price: l.price, npc: l.guard_npc });
  }, Number(process.env.GUARD_SALE_SECONDS ?? 30) * 1000);
}

/* ---------- 結算入帳 ---------- */
function settleMatch(m: Match) {
  db.run("UPDATE matches SET ended_at=?,end_reason=? WHERE id=?", now(), m.endReason, m.id);
  const results: any[] = [];
  for (const r of m.placements()) {
    const userId = m.seats[r.seat].userId;
    db.run("UPDATE match_players SET final_points=?,placement=? WHERE match_id=? AND user_id=?",
      r.points, r.placement, m.id, userId);
    const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
    const reward = m.cfg.format === "single" ? 0 : (PLACEMENT_REWARD[m.cfg.format][r.placement - 1] ?? 0);
    let rankDelta = 0, trialDelta = 0;
    db.tx(() => {
      if (reward > 0) { // 累積只加；可用同步派；私人房同組合遞減屬風紀偵測下一階段
        adjust(userId, "lifetime_points", reward, "placement", m.id);
        adjust(userId, "spendable_points", reward, "placement", m.id);
      }
      const surplus = Math.max(0, Math.min(500, Math.floor((r.points - 25000) / 100)));
      if (surplus > 0) adjust(userId, "market_points", surplus, "surplus_convert", m.id);
      if (!m.cfg.isPrivate && m.cfg.format !== "single") { // 只計隨機匹配排位
        db.run("UPDATE profiles SET ranked_matches=ranked_matches+1 WHERE user_id=?", userId);
        if (!p.graduated) {
          trialDelta = [20, 10, 5, 0][r.placement - 1] ?? 0;
          if (m.cfg.format === "east") trialDelta = Math.floor(trialDelta / 2);
          if (m.cfg.format === "fourWinds") trialDelta = Math.floor(trialDelta * 1.5);
          adjust(userId, "trial_points", trialDelta, "trial_placement", m.id);
          maybeGraduate(userId);
        } else {
          rankDelta = rankPointsDelta({ flower: (p.rank_flower === "xiaoshisuan" ? "poppy" : p.rank_flower) as Exclude<RankFlower, "xiaoshisuan">,
            format: m.cfg.format, placement: r.placement as 1 | 2 | 3 | 4, finalPoints: r.points });
          adjust(userId, "rank_points", rankDelta, "rank_delta", m.id);
        }
      }
    });
    results.push({ seat: r.seat, userId, placement: r.placement, finalPoints: r.points, reward, rankDelta, trialDelta });
  }
  for (const s of m.seats) sendTo(s.userId, { type: "settlement", matchId: m.id, results, profile: profileOf(s.userId) });
  liveMatches.delete(m.id);
}
function maybeGraduate(userId: string) {
  const p = db.get("SELECT * FROM profiles WHERE user_id=?", userId)!;
  if (p.graduated) return;
  const expired = p.trial_ends_at && p.trial_ends_at < now();
  if (p.trial_points >= TRIAL.trialPointsToGraduate || p.ranked_matches >= TRIAL.rankedMatchesToGraduate || expired) {
    const startRank = Math.min(TRIAL.conversionCap, p.trial_points);
    db.tx(() => {
      db.run("UPDATE profiles SET graduated=1,rank_flower='poppy',rank_points=? WHERE user_id=?", startRank, userId);
      adjust(userId, "spendable_points", 200, "early_graduation_reward");
    });
    sendTo(userId, { type: "graduated", rankFlower: "poppy", rankPoints: startRank });
  }
}

/* ---------- WebSocket：配對／私人房／牌局 ---------- */
interface Client { ws: WebSocket; userId: string; queueKey?: string; roomCode?: string; matchId?: string; lastSeen: number }
const clients = new Map<string, Client>();
const queues = new Map<string, string[]>(); // key -> userIds（真人，唔填電腦）
interface Room { code: string; hostId: string; cfg: MatchConfig; members: string[]; ready: Set<string> }
const rooms = new Map<string, Room>();
const liveMatches = new Map<string, Match>();
const userMatch = new Map<string, string>();

function sendTo(userId: string, msg: any) {
  const c = clients.get(userId);
  if (c && c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify(msg));
}
function poolOf(userId: string): string {
  const p = db.get("SELECT graduated,rank_flower FROM profiles WHERE user_id=?", userId);
  return p?.graduated ? `ranked:${p.rank_flower}` : "novice"; // 新手池隔離
}
function startMatch(cfg: MatchConfig, memberIds: string[]) {
  const players = memberIds.map((id) => ({ userId: id,
    name: db.get("SELECT display_name FROM users WHERE id=?", id)?.display_name ?? "玩家" }));
  const m = new Match(cfg, players,
    (ev, toSeat) => { if (toSeat !== undefined) sendTo(m.seats[toSeat].userId, ev);
      else for (const s of m.seats) sendTo(s.userId, ev); },
    (seat, action, tile) => db.run(
      "INSERT INTO actions(match_id,hand_index,seat,action,tile,created_at) VALUES(?,?,?,?,?,?)",
      m.id, m.handIndex, seat, action, tile ?? null, now()),
    (finished) => settleMatch(finished), TURN_SECONDS, CLAIM_SECONDS);
  liveMatches.set(m.id, m);
  db.tx(() => {
    db.run("INSERT INTO matches(id,mode,format,players,is_private,seed,started_at) VALUES(?,?,?,?,?,?,?)",
      m.id, cfg.mode, cfg.format, cfg.players, cfg.isPrivate ? 1 : 0, m.seed, now());
    players.forEach((p, seat) => db.run(
      "INSERT INTO match_players(match_id,user_id,seat) VALUES(?,?,?)", m.id, p.userId, seat));
  });
  memberIds.forEach((id, seat) => { userMatch.set(id, m.id);
    const c = clients.get(id); if (c) { c.matchId = m.id; c.queueKey = undefined; c.roomCode = undefined; }
    sendTo(id, { type: "queue_matched", matchId: m.id, seat, cfg }); });
  m.start();
  return m;
}
function roomState(room: Room) {
  return { type: "room_state", code: room.code, hostId: room.hostId, cfg: room.cfg,
    members: room.members.map((id) => ({ userId: id,
      name: db.get("SELECT display_name FROM users WHERE id=?", id)?.display_name,
      ready: room.ready.has(id), connected: clients.has(id) })),
    waitingForHumans: room.cfg.players - room.members.length };
}
function broadcastRoom(room: Room) { for (const id of room.members) sendTo(id, roomState(room)); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const key = `${req.method} ${url.pathname}`;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const send = (status: number, obj: any) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(obj));
  };
  const handler = routes[key];
  if (!handler) return send(404, { error: "not found" });
  if (maintenanceActive() && key !== "GET /health") return send(503, { error: "線上停伺服更新中，每次更新停服30分鐘", maintenance: maintenanceInfo() });
  let body: any = {};
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const ch of req) chunks.push(ch as Buffer);
    try { body = JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { return send(400, { error: "JSON 唔啱" }); }
  }
  const isPublic = key === "GET /health" || key === "POST /api/auth/guest" || key === "GET /api/market/catalog" || key === "GET /api/temple/catalog" || key === "GET /api/leaderboard";
  let userId = "";
  if (!isPublic) {
    const token = (req.headers.authorization ?? "").replace("Bearer ", "");
    userId = verifyJwt(token) ?? "";
    if (!userId) return send(401, { error: "未登入／token過期" });
    if (db.get("SELECT status FROM users WHERE id=?", userId)?.status === "banned")
      return send(403, { error: "帳戶已被封禁" });
  }
  try { send(200, handler({ userId, body })); }
  catch (e: any) { send(e.status ?? 500, { error: e.message ?? "server error" }); }
});

const wss = new WebSocketServer({ server, path: "/ws" });
wss.on("connection", (ws, req) => {
  if (maintenanceActive()) { ws.send(JSON.stringify({ type: "maintenance", error: "線上停伺服更新中，每次更新停服30分鐘", maintenance: maintenanceInfo() })); return ws.close(); }
  const url = new URL(req.url ?? "/", "http://x");
  const userId = verifyJwt(url.searchParams.get("token") ?? "");
  if (!userId || db.get("SELECT status FROM users WHERE id=?", userId)?.status === "banned") {
    ws.send(JSON.stringify({ type: "error", error: "未登入或已被封禁" })); return ws.close();
  }
  const client: Client = { ws, userId, lastSeen: now() };
  clients.set(userId, client);
  sendTo(userId, { type: "presence", userId, profile: profileOf(userId) });
  const existing = userMatch.get(userId); // 斷線重連快照
  if (existing && liveMatches.has(existing)) {
    const m = liveMatches.get(existing)!;
    const seat = m.seats.findIndex((s) => s.userId === userId);
    m.seats[seat].connected = true; client.matchId = existing;
    sendTo(userId, { type: "reconnect_snapshot", seat, state: m.snapshotFor(seat) });
  }
  ws.on("message", (raw) => {
    client.lastSeen = now();
    let msg: any; try { msg = JSON.parse(raw.toString()); } catch { return; }
    const reply = (o: any) => sendTo(userId, o);
    try {
      switch (msg.type) {
        case "ping": return reply({ type: "pong" });
        case "queue_join": {
          const cfg: MatchConfig = { mode: msg.mode ?? "hk", format: msg.format ?? "hanchan",
            players: msg.players === 3 ? 3 : 4, isPrivate: false, tobiEnabled: false, autoPlayAllowed: false };
          const key = `${cfg.mode}|${cfg.format}|${cfg.players}|${poolOf(userId)}`;
          const q = queues.get(key) ?? []; if (!q.includes(userId)) q.push(userId);
          queues.set(key, q); client.queueKey = key;
          reply({ type: "queue_state", waiting: q.length, need: cfg.players, note: "等候真人玩家，唔填電腦" });
          if (q.length >= cfg.players) { const members = q.splice(0, cfg.players); startMatch(cfg, members); }
          return;
        }
        case "queue_leave": {
          if (client.queueKey) queues.set(client.queueKey,
            (queues.get(client.queueKey) ?? []).filter((id) => id !== userId));
          client.queueKey = undefined; return reply({ type: "queue_state", waiting: 0 });
        }
        case "room_create": {
          const code = randomBytes(3).toString("hex").toUpperCase();
          const cfg: MatchConfig = { mode: msg.mode ?? "hk", format: msg.format ?? "hanchan",
            players: msg.players === 3 ? 3 : 4, isPrivate: true,
            tobiEnabled: msg.tobiEnabled !== false, autoPlayAllowed: msg.autoPlayAllowed !== false };
          const room: Room = { code, hostId: userId, cfg, members: [userId], ready: new Set() };
          rooms.set(code, room); client.roomCode = code;
          db.run("INSERT OR REPLACE INTO rooms(code,host_id,settings,created_at) VALUES(?,?,?,?)",
            code, userId, JSON.stringify(cfg), now());
          return broadcastRoom(room);
        }
        case "room_join": {
          const room = rooms.get(String(msg.code ?? "").toUpperCase());
          if (!room) return reply({ type: "error", error: "房號唔啱" });
          if (!room.members.includes(userId)) {
            if (room.members.length >= room.cfg.players) return reply({ type: "error", error: "房已滿" });
            room.members.push(userId);
          }
          client.roomCode = room.code; return broadcastRoom(room);
        }
        case "room_ready": {
          const room = rooms.get(client.roomCode ?? ""); if (!room) return;
          room.ready.add(userId); broadcastRoom(room);
          if (room.members.length === room.cfg.players && room.ready.size === room.cfg.players) {
            rooms.delete(room.code); startMatch(room.cfg, room.members);
          }
          return;
        }
        case "room_leave": {
          const room = rooms.get(client.roomCode ?? "");
          if (room) { room.members = room.members.filter((id) => id !== userId); room.ready.delete(userId);
            if (room.members.length === 0) rooms.delete(room.code); else broadcastRoom(room); }
          client.roomCode = undefined; return;
        }
        case "discard": case "call": case "win": case "riichi": {
          const m = liveMatches.get(client.matchId ?? "");
          if (!m) return reply({ type: "error", error: "未入牌局" });
          const seat = m.seats.findIndex((s) => s.userId === userId);
          const e = msg.type === "discard" ? m.discard(seat, msg.tile, false)
            : msg.type === "riichi" ? m.discard(seat, msg.tile, true)
            : msg.type === "call" ? m.claim(seat, msg.kind)
            : m.tsumo(seat);
          if (e) reply({ type: "error", error: e });
          return;
        }
        case "afk_confirm": return reply({ type: "presence", ok: true });
        default: return reply({ type: "error", error: `未知事件 ${msg.type}` });
      }
    } catch (e: any) { reply({ type: "error", error: e.message }); }
  });
  ws.on("close", () => {
    if (clients.get(userId)?.ws === ws) clients.delete(userId);
    if (client.queueKey) queues.set(client.queueKey,
      (queues.get(client.queueKey) ?? []).filter((id) => id !== userId));
    const m = liveMatches.get(client.matchId ?? "");
    if (m) { const seat = m.seats.findIndex((s) => s.userId === userId);
      if (seat >= 0) { m.seats[seat].connected = false;
        for (const s of m.seats) sendTo(s.userId, { type: "presence", seat, connected: false }); } }
  });
});

/* 掛機回收：佇列/房間閒置確認，逾時回收座位 */
setInterval(() => {
  for (const c of clients.values()) {
    if (now() - c.lastSeen > 5 * 60000 && (c.queueKey || c.roomCode)) {
      sendTo(c.userId, { type: "afk_warning", note: "閒置太耐，座位將回收" });
      if (c.queueKey) queues.set(c.queueKey, (queues.get(c.queueKey) ?? []).filter((id) => id !== c.userId));
      c.queueKey = undefined;
    }
  }
}, 60000).unref();

server.listen(PORT, () => console.log(`陰間麻雀館後端 listening on :${PORT} db=${DB_FILE}`));
