export interface Env {
  ROOM_DO: DurableObjectNamespace<KakizomeRoomDO>;
}

interface ClientMeta {
  userId: string;
  nickname: string;
  joinedAt: number;
  role: "writer" | "spectator";
  isHost: boolean;
}

interface StrokePoint {
  x: number;
  y: number;
  w: number;
  a: number;
  dry: number;
}

interface StrokeData {
  strokeId: string;
  userId: string;
  targetPaperId: string;
  inkType: "black" | "red" | "gold";
  brushSize: "large" | "small";
  points: StrokePoint[];
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/ws") {
      const roomId = url.searchParams.get("roomId") || "default";
      const id = env.ROOM_DO.idFromName(roomId);
      const stub = env.ROOM_DO.get(id);
      return stub.fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

export class KakizomeRoomDO {
  private sockets = new Map<WebSocket, { userId: string; nickname: string; joinedAt: number }>();
  private mode: "group" | "individual" = "group";
  private strokesByPaper: Record<string, StrokeData[]> = {};

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const url = new URL(request.url);
    const userId = (url.searchParams.get("userId") || `usr_${crypto.randomUUID().slice(0, 8)}`).slice(0, 32);
    const nickname = (url.searchParams.get("nickname") || "参加者").slice(0, 16);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();

    const joinedAt = Date.now();
    this.sockets.set(server, { userId, nickname, joinedAt });

    // 入室者へ現在のモードと過去ストロークを送信（途中入室同期）
    server.send(
      JSON.stringify({
        type: "sync_state",
        mode: this.mode,
        strokesByPaper: this.strokesByPaper,
      })
    );

    this.broadcastParticipants();

    server.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      this.handleMessage(server, event.data);
    });

    const onClose = () => {
      this.sockets.delete(server);
      this.broadcastParticipants();
      // 部屋が空になったらメモリを解放
      if (this.sockets.size === 0) {
        this.strokesByPaper = {};
        this.mode = "group";
      }
    };

    server.addEventListener("close", onClose);
    server.addEventListener("error", onClose);

    return new Response(null, { status: 101, webSocket: client });
  }

  private getRoster(): ClientMeta[] {
    const sorted = [...this.sockets.values()].sort((a, b) => a.joinedAt - b.joinedAt);
    let writerCount = 0;
    return sorted.map((item, idx) => {
      const role: "writer" | "spectator" = writerCount < 20 ? "writer" : "spectator";
      if (role === "writer") writerCount++;
      return {
        userId: item.userId,
        nickname: item.nickname,
        joinedAt: item.joinedAt,
        role,
        isHost: idx === 0,
      };
    });
  }

  private broadcastParticipants(): void {
    const roster = this.getRoster();
    const payload = JSON.stringify({ type: "participants", participants: roster });
    for (const ws of this.sockets.keys()) {
      try {
        ws.send(payload);
      } catch {
        // 切断済みソケットは無視
      }
    }
  }

  private broadcastToOthers(sender: WebSocket, rawText: string): void {
    for (const ws of this.sockets.keys()) {
      if (ws === sender) continue;
      try {
        ws.send(rawText);
      } catch {
        // 無視
      }
    }
  }

  private handleMessage(sender: WebSocket, rawText: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawText);
    } catch {
      return;
    }

    const senderInfo = this.sockets.get(sender);
    const roster = this.getRoster();
    const me = roster.find((p) => p.userId === senderInfo?.userId);
    if (!me) return;

    if (msg.type === "stroke_completed") {
      if (me.role !== "writer") return;
      const stroke = msg.stroke as StrokeData | undefined;
      if (!stroke?.targetPaperId || !Array.isArray(stroke.points)) return;

      const list = this.strokesByPaper[stroke.targetPaperId] ?? [];
      list.push({ ...stroke, userId: me.userId });
      this.strokesByPaper[stroke.targetPaperId] = list;

      this.broadcastToOthers(
        sender,
        JSON.stringify({ type: "stroke_completed", stroke: { ...stroke, userId: me.userId } })
      );
      return;
    }

    if (msg.type === "cursor_move") {
      if (me.role !== "writer") return;
      this.broadcastToOthers(
        sender,
        JSON.stringify({
          type: "cursor_move",
          userId: me.userId,
          nickname: me.nickname,
          paperId: msg.paperId,
          x: msg.x,
          y: msg.y,
          isDrawing: Boolean(msg.isDrawing),
          updatedAt: Date.now(),
        })
      );
      return;
    }

    if (msg.type === "canvas_action") {
      const action = msg.action;

      if (action === "UNDO") {
        if (me.role !== "writer" || this.mode !== "group") return;
        const groupList = this.strokesByPaper["group_canvas"] ?? [];
        const idx = [...groupList]
          .map((s, i) => ({ s, i }))
          .reverse()
          .find((item) => item.s.userId === me.userId)?.i;
        if (idx === undefined) return;
        const removed = groupList[idx];
        groupList.splice(idx, 1);
        this.strokesByPaper["group_canvas"] = groupList;

        const out = JSON.stringify({
          type: "canvas_action",
          action: "UNDO",
          targetStrokeId: removed.strokeId,
        });
        sender.send(out);
        this.broadcastToOthers(sender, out);
        return;
      }

      if (action === "CLEAR_PAPER") {
        const targetPaperId = String(msg.targetPaperId || "");
        if (this.mode === "group") {
          if (!me.isHost) return;
          this.strokesByPaper["group_canvas"] = [];
        } else {
          if (me.role !== "writer" || targetPaperId !== me.userId) return;
          this.strokesByPaper[targetPaperId] = [];
        }

        const out = JSON.stringify({
          type: "canvas_action",
          action: "CLEAR_PAPER",
          targetPaperId: this.mode === "group" ? "group_canvas" : me.userId,
        });
        sender.send(out);
        this.broadcastToOthers(sender, out);
        return;
      }

      if (action === "CHANGE_MODE") {
        if (!me.isHost) return;
        if (msg.newMode === "group" || msg.newMode === "individual") {
          this.mode = msg.newMode;
          const out = JSON.stringify({
            type: "canvas_action",
            action: "CHANGE_MODE",
            newMode: this.mode,
          });
          sender.send(out);
          this.broadcastToOthers(sender, out);
        }
      }
    }
  }
}
