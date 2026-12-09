// ローカル発表連携 v1 の値スキーマ(参照用)。
// このファイルは import せず、実装時にコピー&参照すること。
// 出典: docs/local-narration.md
// 実装上の正: tc-presenter/cli/present.ts・cli/streaming.ts, tc-streaming/server/{index,subtitle,avatar}.mjs

/** 行 ID。`^[A-Za-z0-9_-]{1,64}$`。推奨は `<itemId>-<index>`。 */
export type LineId = string;

// --- 進行役が公開する口(GET /state, GET /feed) ---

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

/** `GET /state` の本文と、`/feed` の `state` イベント。 */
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
      };
    }
  | { type: "line-end"; data: { itemId: string; index: number } }
  | { type: "done"; data: { itemId: string } }
  | { type: "ended"; data: { talkId: string } };

// --- 合成役が受け付ける口(POST/PATCH /subtitle, POST /avatar) ---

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
  | { type: "stop" };
