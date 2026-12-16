/** 前後端共用聯機協定（WebSocket 事件） */
export type ClientEvent =
  | "auth" | "queue_join" | "queue_leave"
  | "room_create" | "room_join" | "room_ready" | "room_leave"
  | "discard" | "call" | "win" | "riichi"
  | "afk_confirm" | "appeal_submit";

export type ServerEvent =
  | "presence" | "reconnect_snapshot"
  | "queue_matched" | "room_state"
  | "hand_start" | "draw" | "discard" | "call" | "win" | "draw_game"
  | "renchan" | "extension" | "tobi"
  | "hand_settle" | "match_settle"
  | "tenpai_hint" | "spirit_voice"
  | "afk_warning" | "warning_screen" | "seat_reclaim" | "ban_notice";

export interface RoomSettings {
  mode: "hk" | "gd" | "jp" | "tw";
  format: "single" | "east" | "hanchan" | "fourWinds";
  players: 3 | 4;
  isPrivate: boolean;
  tobiEnabled: boolean;       // 擊飛：私人房選項，隨機匹配固定 false
  autoPlayAllowed: boolean;   // 托管：私人房房主設定，排位固定 false
  benchmarkPoints: number;    // 基準點，四麻30000 / 三麻40000
  password?: string;
}
