# Trailer Resolver

A Vetro Shard that runs a self-only local HTTP resolver (`http://127.0.0.1:8102` on Tizen 8 and older, or self-only LAN mode on port `8102` for Tizen 9+) for ad-free direct trailer streams (MPEG-DASH, HLS, and progressive MP4) with WebVTT captions, paired with [NuvioTVSmart (`build/samsung-vetro`)](https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/tree/build/samsung-vetro).

## What it does

- Resolves YouTube trailer IDs or URLs via InnerTube client profiles (`VISIONOS`, `IOS`, `ANDROID`) with automatic fallback, EU consent (`SOCS`) handling, and exponential-backoff rate-limit protection.
- Serves static MPEG-DASH manifests (`/mpd`) pairing 1080p H.264 (`avc1`) video and default-track AAC (`mp4a`, filtering out non-default dubs) over local `/stream` range-forwarding endpoints.
- Falls back to HLS (`/hls`) or progressive MP4 (`/stream`) when adaptive pairs are unavailable.
- Proxies WebVTT subtitle tracks (`/captions`) with proper `fmt=vtt` query normalization.
- Exposes a status page in the Vetro dashboard (`Trailers` tab) with live enable/disable toggle, cache clear, and metrics, plus a **Trailers** card in the Vetro TV Launcher Control Center (`controlCenter`).

## Controls

- **Vetro Dashboard (`Vetro Shards -> Trailers`):** toggle **Enable ad-free trailer resolver (`127.0.0.1:8102`)** live (`POST toggle`, persisted as `enabled` in `config.json`), refresh live metrics, or clear the extraction cache. When disabled, `127.0.0.1:8102` stays unbound so players fall back cleanly to standard embeds.
- **TV Launcher Control Center (`Trailers` card):**
  - **Ad-free Trailers (`on` / `off`):** toggles the local resolver live and persists `enabled` in `config.json`.
  - **Clear trailer cache (`<n> cached`):** clears the in-memory extraction cache and token store.

## Permissions

None (`permissions: []`). This Shard does not request `exec` and runs zero root shell commands.

## Network

- **Local listener (self-only):**
  - On Tizen 8 and older: binds strictly to `127.0.0.1:8102` (`loopback` mode).
  - On Tizen 9+ (detected from `/etc/tizen-release`, where WRT blocks `127.0.0.1`): binds `0.0.0.0:8102` (`lan` mode) so the TV app can connect via its own LAN IP, while enforcing `address.isLocal(remoteAddress, os.networkInterfaces())` at the top of every request and returning `403 {"ok":false,"error":"local tv only"}` to any external LAN peer.
  - Configurable via `config.json`: `{"port": 8102, "proxy": "loopback" | "lan"}` (default: automatic).
  - Emits absolute stream/subtitle/MPD `<BaseURL>` links from a validated `requestBaseUrl(req)` (accepting `Host` only when its hostname is `127.0.0.1`, `localhost`, or one of the TV's own addresses and its port matches the bound port).
  - `GET /health`
  - `GET /trailer?v=<id>&youtube_url=<url>&lang=<lang>&maxHeight=<1080>`
  - `GET /mpd?token=<tok>`
  - `GET /hls?token=<tok>`
  - `GET /stream?token=<tok>&track=v|a`
  - `GET /captions?token=<tok>&idx=<n>`
- **Outbound HTTPS:**
  - `www.youtube.com`: fetches watch configuration (`INNERTUBE_API_KEY`, `VISITOR_DATA`) and calls `/youtubei/v1/player` with public InnerTube client contexts.
  - `*.googlevideo.com`: proxies media byte ranges (`/stream`, `/hls`) and timedtext WebVTT tracks (`/captions`) on demand, aborting upstream sockets immediately when the client disconnects.
  - `raw.githubusercontent.com`: optional non-blocking background refresh every 24 hours of `NuvioMedia/NuvioTV`'s `InAppYouTubeExtractor.kt` client profile definitions, falling back cleanly to the built-in profiles on any error.

## Data it keeps

- `clients-cache.json` inside the plugin's own directory (`ctx.dataDir` / `ctx.dir`): cached InnerTube client profiles from the 24-hour background sync.
- `config.json` (optional, managed by Vetro): custom `port` override if configured.
- In-memory only: bounded 64-entry LRU extraction cache (TTL capped at 2 hours / upstream `expire` minus 10 minutes) and opaque stream tokens. Nothing is sent to third-party analytics or external servers.

## Install and use

### From a `.vplugin` file (Developer mode)

1. Build and verify the bundle locally:
   ```sh
   node pack.cjs
   node test.cjs
   ```
   This produces `dist/trailer-resolver-0.1.0.vplugin` and validates it against Vetro's `checkBundle`.
2. In the Vetro dashboard, open **Vetro Shards -> Install from a file or develop a Shard**.
3. Enable **Developer mode**, select `dist/trailer-resolver-0.1.0.vplugin`, and confirm.
4. Switch **Trailer Resolver** on. Its **Trailers** tab appears in the dashboard while running, and [NuvioTVSmart (`build/samsung-vetro`)](https://github.com/swiezaczek/NuvioTVSmart-by-Swiezaczek/tree/build/samsung-vetro) automatically discovers the local resolver (`127.0.0.1:8102` on Tizen 8 and older, or dynamic TV LAN IP port `8102` via `webapis.network.getIp()` on Tizen 9+).

### From a signed Catalog (if published)

Open **Vetro Shards -> Load plugin catalog**, install **Trailer Resolver**, and switch it on.

## Uninstall and clean up

1. Switch **Trailer Resolver** off in **Vetro Shards** (cleanly stops the `127.0.0.1:8102` server and destroys active sockets).
2. Click **Remove** in **Vetro Shards** to delete the plugin folder, `clients-cache.json`, and `config.json`.

## Legal

Unofficial tool, not affiliated with Google, YouTube, or Samsung. Automated extraction may violate YouTube's Terms of Service or trigger rate limits; use at your own risk. Licensed under the [MIT License](LICENSE).
