/**
 * 陰間麻雀館 — 共用遊戲引擎核心常數與狀態機
 * 前後端共用：伺服器權威判定，客戶端預覽一致。
 */

export type MahjongMode = "hk" | "gd" | "jp"; // 港麻 / 廣麻 / 日麻
export type PlayerCount = 3 | 4;
export type MatchFormat = "single" | "east" | "hanchan" | "fourWinds";
// 一局戰 / 東風戰 / 半莊戰 / 四圈戰

export type Wind = "east" | "south" | "west" | "north";
export const WINDS: Wind[] = ["east", "south", "west", "north"];

/** 預定局數（不含連莊本場與延長戰） */
export function scheduledHands(format: MatchFormat, players: PlayerCount): number {
  const perWind = players; // 每圈每人做一次莊
  switch (format) {
    case "single": return 1;
    case "east": return perWind;
    case "hanchan": return perWind * 2;
    case "fourWinds": return perWind * 4;
  }
}

/** 起始點數與基準點 */
export const START_POINTS: Record<PlayerCount, number> = { 4: 25000, 3: 35000 };
export const BENCHMARK_POINTS: Record<PlayerCount, number> = { 4: 30000, 3: 40000 };

/** 名次獎勵積分（冠/亞/季/殿），三麻取首三名 */
export const PLACEMENT_REWARD: Record<MatchFormat, number[]> = {
  single: [0, 0, 0, 0],          // 一局戰不派排位積分
  east: [40, 20, 10, 5],
  hanchan: [80, 40, 20, 10],
  fourWinds: [120, 60, 30, 10],
};

/** 段位 */
export type RankFlower = "xiaoshisuan" | "poppy" | "crystalOrchid" | "datura" | "higanbana";
// 小石蒜（試用）/ 罌粟花 / 水晶蘭 / 曼陀羅花 / 彼岸花（曼珠沙華）

export const RANK_NAMES: Record<RankFlower, string> = {
  xiaoshisuan: "小石蒜",
  poppy: "罌粟花",
  crystalOrchid: "水晶蘭",
  datura: "曼陀羅花",
  higanbana: "彼岸花（曼珠沙華）",
};

/** 磨砂呼吸暗燈色（段位花色） */
export const RANK_DIM_LIGHT: Record<RankFlower, string> = {
  xiaoshisuan: "淡暗綠芽光",
  poppy: "暗橙",
  crystalOrchid: "暗綠",
  datura: "暗紫",
  higanbana: "暗酒紅",
};

/** 小階門檻（賽季段位分累計）：初綻 / 盛放 / 夜放 */
export const SUBRANK_THRESHOLDS: { flower: RankFlower; sub: string; points: number }[] = [
  { flower: "poppy", sub: "初綻", points: 0 },
  { flower: "poppy", sub: "盛放", points: 200 },
  { flower: "poppy", sub: "夜放", points: 400 },
  { flower: "crystalOrchid", sub: "初綻", points: 600 },
  { flower: "crystalOrchid", sub: "盛放", points: 850 },
  { flower: "crystalOrchid", sub: "夜放", points: 1100 },
  { flower: "datura", sub: "初綻", points: 1350 },
  { flower: "datura", sub: "盛放", points: 1650 },
  { flower: "datura", sub: "夜放", points: 1950 },
  { flower: "higanbana", sub: "初綻", points: 2250 },
  { flower: "higanbana", sub: "盛放", points: 2650 },
  { flower: "higanbana", sub: "夜放", points: 3050 },
];

/** 段位場費（半莊基準，東風減半、四圈×1.5，只扣段位分） */
export const RANK_MATCH_FEE: Record<Exclude<RankFlower, "xiaoshisuan">, number> = {
  poppy: 10,
  crystalOrchid: 20,
  datura: 30,
  higanbana: 40,
};

export function formatScale(format: MatchFormat): number {
  return format === "east" ? 0.5 : format === "fourWinds" ? 1.5 : format === "hanchan" ? 1 : 0;
}

/** 段位分變化 = 名次獎勵 − 段位場費 + 點數表現加成 + 連勝/越級加成 */
export function rankPointsDelta(opts: {
  flower: Exclude<RankFlower, "xiaoshisuan">;
  format: MatchFormat;
  placement: 1 | 2 | 3 | 4;
  finalPoints: number;
  streakBonus?: number;   // 連續冠軍，封頂+15
  upsetBonus?: number;    // 擊敗高一朵花對手，封頂+10
}): number {
  const reward = PLACEMENT_REWARD[opts.format][opts.placement - 1] ?? 0;
  const fee = RANK_MATCH_FEE[opts.flower] * formatScale(opts.format);
  const pointsBonus = opts.finalPoints >= 50000 ? 10 : opts.finalPoints >= 40000 ? 5 : opts.finalPoints < 0 ? -5 : 0;
  const streak = Math.min(opts.streakBonus ?? 0, 15);
  const upset = Math.min(opts.upsetBonus ?? 0, 10);
  return reward - fee + pointsBonus + streak + upset;
}

/** 小石蒜試用期 */
export const TRIAL = {
  days: 90,
  trialPointsToGraduate: 300,
  rankedMatchesToGraduate: 30,
  antiSmurfMinMatches: 15,
  antiSmurfWinRate: 0.6,
  antiSmurfWinStreak: 5,
  conversionCap: 100, // 試煉分轉段位分封頂
};

/**
 * 每局結束判定次序（狀態機核心）：
 * 1. 擊飛（私人房開啟且有人點數 < 0）→ 即時完場
 * 2. 延長戰中有人達基準點 → 完場
 * 3. 莊家和牌或流局聽牌 → 連莊（下一本場，局數不推進）
 * 4. 落莊推進；預定最後一局後全員未達基準點 → 南入/西入延長
 */
export type HandEndDecision =
  | { type: "tobiEnd"; bankruptPlayers: number[] }
  | { type: "benchmarkEnd" }
  | { type: "renchan"; honba: number }
  | { type: "advance" }
  | { type: "enterExtension"; nextWind: Wind }
  | { type: "scheduledEnd" };

export function decideHandEnd(opts: {
  points: number[];
  players: PlayerCount;
  format: MatchFormat;
  isPrivateRoom: boolean;
  tobiEnabled: boolean;
  inExtension: boolean;
  dealerWon: boolean;
  dealerTenpaiAtDraw: boolean;
  honba: number;
  isScheduledLastHand: boolean;
  currentWind: Wind;
}): HandEndDecision {
  const benchmark = BENCHMARK_POINTS[opts.players];
  if (opts.isPrivateRoom && opts.tobiEnabled) {
    const bankrupt = opts.points.map((p, i) => (p < 0 ? i : -1)).filter((i) => i >= 0);
    if (bankrupt.length > 0) return { type: "tobiEnd", bankruptPlayers: bankrupt };
  }
  if (opts.inExtension && opts.points.some((p) => p >= benchmark)) {
    return { type: "benchmarkEnd" };
  }
  if (opts.dealerWon || opts.dealerTenpaiAtDraw) {
    return { type: "renchan", honba: opts.honba + 1 };
  }
  if (opts.isScheduledLastHand && !opts.inExtension) {
    if (opts.format === "fourWinds" || opts.format === "single") return { type: "scheduledEnd" };
    if (opts.points.every((p) => p < benchmark)) {
      const nextWind = WINDS[(WINDS.indexOf(opts.currentWind) + 1) % 4];
      return { type: "enterExtension", nextWind }; // 東風→南入，半莊→西入
    }
    return { type: "scheduledEnd" };
  }
  return { type: "advance" };
}

/** 托管適用範圍：只限小石蒜試用期與私人房；正式排位停用 */
export function autoPlayAllowed(opts: { inTrial: boolean; isPrivateRoom: boolean; hostAllowsAutoPlay?: boolean }): boolean {
  if (opts.inTrial) return true;
  if (opts.isPrivateRoom) return opts.hostAllowsAutoPlay !== false;
  return false;
}

/** 風紀：三次正式警告無效再犯永久Ban */
export const DISCIPLINE = {
  formalWarningsBeforeBan: 3,
  warningWindowDays: 90,
  fleeRankPenalty: 50,
  appealDays: 14,
};
