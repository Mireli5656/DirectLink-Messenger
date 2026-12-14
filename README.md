# DirectLink Messenger

A peer-to-peer Android messenger. Cloudflare handles signaling only; messages travel directly between devices over a WebRTC DataChannel.

> Status: Stage 1 of 5 (signaling server). The Android app is not included yet.

## Architecture

    Android A <── WSS ──> Worker + Durable Object <── WSS ──> Android B
    Android A <────── WebRTC DataChannel (STUN only) ──────> Android B

## API

| Request | Result |
|---|---|
| `POST /rooms` | `{code, token, expiresAt}` for the host |
| `POST /rooms/{code}/join` | `{token, expiresAt}`, works once |
| `GET /rooms/{code}/ws` with `Authorization: Bearer <token>` | WebSocket |

Clients send `{type: "offer" | "answer" | "ice" | "key", data}`. The server forwards these to the peer and also emits `ready` and `peer-left`. Rooms expire after 10 minutes; an established P2P session is unaffected.

## Deployment

1. Create a Cloudflare API token with the "Edit Cloudflare Workers" template.
2. Add the repository secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`.
3. Push to `main`, or run the "Deploy signaling" workflow manually.

## Testing

```bash
curl -X POST https://directlink-signaling.<subdomain>.workers.dev/rooms
curl -X POST https://directlink-signaling.<subdomain>.workers.dev/rooms/<CODE>/join
```

Running the second command again returns `room_full`.

## Limitations

- No TURN relay: some NATs (symmetric NAT, some CGNAT) will not connect. The app will report the failure.
- A malicious signaling server could attempt a man-in-the-middle attack on key exchange. Users will compare a safety code to detect it (Stage 4).
- STUN servers and your peer can see your IP address.
- Rate limiting is approximate and applied per Cloudflare location.

## Roadmap

- [x] 1. Signaling server and deployment
- [ ] 2. Android project, UI (dark/light), APK build with GitHub Actions
- [ ] 3. WebSocket + WebRTC, connection status, reconnection
- [ ] 4. End-to-end encryption, replay protection, delivery status
- [ ] 5. Two-device testing guide (Android 11, different Wi-Fi networks)

