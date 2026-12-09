// Stage Link v1(`tc-stage-link/1`)の値スキーマ(参照用)。
// このファイルは import せず、実装時にコピー&参照すること。
// 出典: docs/stage-link-v1.md(仕様の正)。アバターへの指示の意味は docs/avatar-link-v1.md。

/** 行 ID。`^[A-Za-z0-9_-]{1,64}$`。推奨は `<itemId>-<index>`。 */
export type LineId = string;

// --- 進行役が公開する口(任意。GET /state, GET /feed) ---

/** tc-presenter の `GET /state` の読み上げ部分。進行役ごとに異なってよい。 */
export interface NarrationState {
  talkId: string;
  itemId: string;
  index: number;
  lines: number;
  /** 話している行。話していなければ "" */
  text: string;
  speaking: boolean;
  done: boolean;
  updatedAt: number;
}

/** tc-presenter の `GET /state` の本文と、`/feed` の `state` イベント。 */
export interface NarrationSnapshot {
  talkId: string;
  format: "slides" | "chat";
  title: string;
  status: "draft" | "live" | "ended";
  sent: number;
  prepared: number;
  updatedAt: number;
  last: { id: string; kind: string } | null;
  /** 読み上げていなければ null */
  narration: NarrationState | null;
}

/** `/feed` の Server-Sent Events。`event:` が type、`data:` が data。 */
export type NarrationFeedEvent =
  | { type: "state"; data: NarrationSnapshot | null }
  | {
      type: "line";
      data: {
        itemId: string;
        index: number;
        lines: number;
        text: string;
        /** `/sound/<name>`。音声なしなら null */
        sound: string | null;
        ms: number | null;
        /** 舞台へ送った行 ID。舞台へ送る進行役は付けるべき(SHOULD) */
        lineId?: LineId;
      };
    }
  | { type: "line-end"; data: { itemId: string; index: number } }
  | { type: "done"; data: { itemId: string } }
  | { type: "ended"; data: { talkId: string } };

// --- 舞台が受け付ける口(POST/PATCH /subtitle, POST /avatar, GET /avatar/state) ---

/**
 * 舞台は最新の 1 行だけを持つ。消すための口は v1 にない(空の text は 400)。
 * いつ消すかは舞台が決める。アバターが同じ id の行を話している間は消さないべき(SHOULD)。
 */
export interface SubtitleLine {
  id: LineId;
  /** 1〜2000 文字 */
  text: string;
  source: "core" | "avatar";
  /** 言語コード → 訳。最大 8 言語 */
  translations?: Record<string, string>;
}

export type AvatarEmotion = "neutral" | "happy" | "angry" | "sad" | "relaxed" | "surprised";

/** Avatar Link v1 の brain → host メッセージを、封筒なし・`t` の代わりに `type` で送る。 */
export type AvatarCommand =
  | {
      type: "say";
      lineId: LineId;
      text: string;
      emotion?: AvatarEmotion;
      audio?: "host" | "brain";
      /** 合成済みの音声(デコード後 2 MiB まで)。audio が "host" のときだけ */
      audioBase64?: string;
    }
  | { type: "delta"; lineId: LineId; text: string }
  | { type: "emotion"; emotion: AvatarEmotion; weight?: number }
  | { type: "motion"; name: string }
  | { type: "speaking"; active: boolean; lineId?: LineId }
  | { type: "mouth"; level: number }
  /** 話している行と待っている行をすべて捨てる。舞台は話していた行の字幕を消してよい(MAY) */
  | { type: "stop" };

/** `GET /avatar/state` の本文。 */
export interface AvatarState {
  /** アバターの行を鳴らすもの(アバターの部品)がつながっているか(`X-Avatar-Connected` と同じ) */
  connected: boolean;
  speaking: boolean;
  /**
   * 話している、または最後に話した行。まだ何も話していなければなし。
   * 最後に話した行と同じ ID の行を受け取り、まだ話し始めていない間もなし(SHOULD)。
   */
  lineId?: LineId;
}
