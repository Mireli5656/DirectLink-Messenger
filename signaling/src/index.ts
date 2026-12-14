import { DurableObject } from "cloudflare:workers";

export interface Env {
  ROOMS: DurableObjectNamespace<Room>;
  LIMITER: RateLimit;
}

type Role = "host" | "guest";
interface Meta { hostHash: string; guestHash?: string; expiresAt: number }

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // 32 symbols: no modulo bias
const CODE_RE = /^[2-9A-HJ-NP-Z]{8}$/;
const TTL_MS = 10 * 60 * 1000;
const MAX_BYTES = 16 * 1024;
const MAX_PER_WINDOW = 60; // messages per socket per 10 s
const ALLOWED = new Set(["offer", "answer", "ice", "key"]);

const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
const newToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const newCode = () =>
  [...crypto.getRandomValues(new Uint8Array(8))].map((x) => ALPHABET[x & 31]).join("");
const sha256 = async (s: string) =>
  hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    const ip = req.headers.get("CF-Connecting-IP") ?? "local";
    const match = pathname.match(/^\/rooms(?:\/([^/]+)\/(join|ws))?$/);
    if (!match) return json({ error: "not_found" }, 404);
    const [, code, action = "create"] = match;

    const { success } = await env.LIMITER.limit({ key: `${action}:${ip}` });
    if (!success) return json({ error: "rate_limited" }, 429);

    if (action === "create") {
      if (req.method !== "POST") return json({ error: "method" }, 405);
      for (let i = 0; i < 3; i++) {
        const c = newCode();
        const token = newToken();
        const expiresAt = Date.now() + TTL_MS;
        const room = env.ROOMS.get(env.ROOMS.idFromName(c));
        if (await room.create(await sha256(token), expiresAt)) {
          return json({ code: c, token, expiresAt }, 201);
        }
      }
      return json({ error: "try_again" }, 503);
    }

    if (!code || !CODE_RE.test(code)) return json({ error: "bad_code" }, 400);
    const room = env.ROOMS.get(env.ROOMS.idFromName(code));

    if (action === "join") {
      if (req.method !== "POST") return json({ error: "method" }, 405);
      const token = newToken();
      const result = await room.join(await sha256(token));
      if (result.status !== 200) return json({ error: result.error }, result.status);
      return json({ token, expiresAt: result.expiresAt });
    }

    return room.fetch(req);
  },
} satisfies ExportedHandler<Env>;

export class Room extends DurableObject<Env> {
  async create(hostHash: string, expiresAt: number): Promise<boolean> {
    if (await this.ctx.storage.get("meta")) return false;
    await this.ctx.storage.put<Meta>("meta", { hostHash, expiresAt });
    await this.ctx.storage.setAlarm(expiresAt);
    return true;
  }

  async join(guestHash: string) {
    const meta = await this.meta();
    if (!meta) return { status: 404, error: "room_not_found", expiresAt: 0 };
    if (meta.guestHash) return { status: 409, error: "room_full", expiresAt: 0 };
    await this.ctx.storage.put<Meta>("meta", { ...meta, guestHash });
    return { status: 200, error: "", expiresAt: meta.expiresAt };
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "upgrade_required" }, 426);
    }
    const meta = await this.meta();
    const token = req.headers.get("Authorization")?.replace(/^Bearer /, "");
    if (!meta || !token) return json({ error: "unauthorized" }, 401);
    const hash = await sha256(token);
    const role: Role | null =
      hash === meta.hostHash ? "host" : hash === meta.guestHash ? "guest" : null;
    if (!role) return json({ error: "unauthorized" }, 401);

    // Reconnect: the new socket replaces the old one.
    for (const old of this.ctx.getWebSockets(role)) old.close(4000, "replaced");

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment({ role, start: Date.now(), count: 0 });

    if (this.open("host").length && this.open("guest").length) {
      this.send("host", { type: "ready", role: "host" });
      this.send("guest", { type: "ready", role: "guest" });
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string" || new TextEncoder().encode(raw).length > MAX_BYTES) {
      return ws.close(1009, "invalid_size");
    }
    const at = ws.deserializeAttachment() as { role: Role; start: number; count: number };
    const now = Date.now();
    if (now - at.start > 10_000) { at.start = now; at.count = 0; }
    if (++at.count > MAX_PER_WINDOW) return ws.close(1008, "rate_limited");
    ws.serializeAttachment(at);

    let msg: { type?: unknown; data?: unknown };
    try { msg = JSON.parse(raw); } catch { return ws.close(1007, "bad_json"); }
    if (typeof msg?.type !== "string" || !ALLOWED.has(msg.type)) {
      return ws.close(1008, "bad_type");
    }
    // Strict P2P: relay (TURN) candidates are never forwarded.
    if (/ typ relay/.test(JSON.stringify(msg.data ?? ""))) return;

    this.send(at.role === "host" ? "guest" : "host", { type: msg.type, data: msg.data });
  }

  async webSocketClose(ws: WebSocket) {
    const { role } = ws.deserializeAttachment() as { role: Role };
    try { ws.close(1000); } catch { /* already closed */ }
    if (!this.open(role).some((s) => s !== ws)) {
      this.send(role === "host" ? "guest" : "host", { type: "peer-left" });
    }
  }

  async webSocketError(ws: WebSocket) {
    await this.webSocketClose(ws);
  }

  async alarm() {
    for (const ws of this.ctx.getWebSockets()) ws.close(4001, "room_expired");
    await this.ctx.storage.deleteAll();
  }

  private async meta(): Promise<Meta | undefined> {
    const meta = await this.ctx.storage.get<Meta>("meta");
    return meta && meta.expiresAt > Date.now() ? meta : undefined;
  }

  private open(role: Role) {
    return this.ctx.getWebSockets(role).filter((s) => s.readyState === 1);
  }

  private send(role: Role, payload: unknown) {
    for (const ws of this.open(role)) ws.send(JSON.stringify(payload));
  }
  }
