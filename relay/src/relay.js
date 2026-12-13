// cfrouter-relay — chain-outbound forwarding Worker (BPB-style).
//
// One instance per egress country. The main cfrouter Worker calls this
// relay; the relay then reaches the upstream provider THROUGH a chain proxy
// (HTTP CONNECT or SOCKS5) using a raw TCP socket (`cloudflare:sockets`),
// exactly like BPB's handleTCPOutBound. The egress IP/country an upstream
// sees is therefore the CHAIN PROXY's, not Cloudflare's colo — placement is
// irrelevant, which is why this works from the dashboard alone where
// placement hints could not be made to stick over bindings/public routes.
//
// Why sockets and not fetch(): a Worker fetch() always leaves from the
// executing colo and cannot be tunnelled. connect() gives a raw TCP socket
// we can hand to a proxy (CONNECT/SOCKS5 handshake), then wrap in TLS and
// speak HTTP over it. That is the whole trick BPB relies on.
//
// Config (env vars on the relay, set in the dashboard under Settings →
// Variables — never in code):
//   RELAY_TOKEN        shared secret with cfrouter (required)
//   CHAIN_PROXY        one chain proxy, format:
//                        http://[user:pass@]host:port
//                        socks5://[user:pass@]host:port
//                        socks5h://[user:pass@]host:port   (remote DNS)
//                        host:port                          (plain HTTP CONNECT)
//                        user:pass@host:port                (SOCKS5)
//                      Multiple proxies: comma-separated; the relay picks
//                      per-request (round-robin). Empty/unset = direct.
//   CHAIN_PROXY_2 …    (optional numbered fallbacks are NOT supported —
//                      use the comma list in CHAIN_PROXY instead)
//
// Protocol (sent by cfrouter's egressFetch — keep both sides in sync):
//   POST /forward  { url, method, headers, body }
//     → relay tunnels via chain (or direct fetch when no chain set) and
//       streams the upstream response back unchanged.
//   GET /health    → { ok, colo, country, chain: "set"|"direct", proxies: n }
//   GET /ip-probe  → asks an IP-echo service THROUGH the chain what egress
//       IP/country it sees. This is the ground truth for rate limits.
//   Every /forward response carries `x-relay-egress: <chain host or "direct">`.

import { connect } from "cloudflare:sockets";

// Per-isolate memo of parsed CHAIN_PROXY lists keyed by the raw string:
// every /forward used to re-parse (regex per proxy) before dialling.
const _chainCache = new Map();
function cachedChainProxies(raw) {
  const key = String(raw || "");
  let hit = _chainCache.get(key);
  if (!hit) {
    hit = parseChainProxies(key);
    if (_chainCache.size >= 8) _chainCache.clear();
    _chainCache.set(key, hit);
  }
  return hit;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/health") {
      const proxies = cachedChainProxies(env.CHAIN_PROXY);
      return json({
        ok: true,
        colo: request.cf?.colo || null,
        country: request.cf?.country || null,
        chain: proxies.length ? "set" : "direct",
        proxies: proxies.length,
      });
    }

    if (url.pathname !== "/forward" && url.pathname !== "/ip-probe") {
      return new Response("cfrouter-relay: POST /forward or GET /ip-probe only", { status: 404 });
    }
    if (url.pathname === "/forward" && request.method !== "POST") {
      return new Response("cfrouter-relay: POST /forward only", { status: 404 });
    }

    const expected = (env.RELAY_TOKEN || "").trim();
    if (!expected) {
      return new Response("Relay token not configured", { status: 503 });
    }
    if (request.headers.get("x-relay-token") !== expected) {
      return new Response("Unauthorized", { status: 401 });
    }

    if (url.pathname === "/ip-probe") {
      // Subscription probe: cfrouter may POST {config} to probe THROUGH a
      // specific subscription config. GET (legacy) probes via env chain.
      let probeConfig = null;
      if (request.method === "POST") {
        try { const b = await request.json(); if (b && b.config) probeConfig = b.config; } catch (e) {}
      }
      return ipProbe(request, env, probeConfig);
    }

    let spec;
    try {
      spec = await request.json();
    } catch (e) {
      return new Response("Invalid JSON body", { status: 400 });
    }
    if (!spec || typeof spec.url !== "string" || !/^https:\/\//i.test(spec.url)) {
      return new Response("spec.url must be an https URL", { status: 400 });
    }

    const method = (spec.method || "GET").toUpperCase();
    try {
      const { response, via } = await forwardViaChain(spec, env);
      const headers = stripFraming(new Headers(response.headers));
      headers.set("x-relay-egress", via);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch (e) {
      return json({ error: { message: `Relay forward failed: ${e.message || e}` } }, 502);
    }
  },
};

// ─── Chain proxy parsing ────────────────────────────────────────────────
// Accepts: http://, socks5://, socks5h://, bare host:port (HTTP CONNECT),
// user:pass@host:port (SOCKS5). Comma-separated list = rotation pool.
function parseChainProxies(raw) {
  const out = [];
  for (const part of String(raw || "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const parsed = parseChainProxyOne(trimmed);
    if (parsed) out.push(parsed);
  }
  return out;
}

function parseChainProxyOne(raw) {
  let s = raw.trim();
  let type = null;
  const schemeMatch = s.match(/^(socks5h?|https?):\/\//i);
  if (schemeMatch) {
    type = schemeMatch[1].toLowerCase();
    s = s.slice(schemeMatch[0].length);
  }
  // Strip path (proxies are host:port endpoints)
  s = s.split("/")[0];
  let username = "", password = "";
  const at = s.lastIndexOf("@");
  if (at >= 0) {
    const creds = s.slice(0, at);
    s = s.slice(at + 1);
    const colon = creds.indexOf(":");
    if (colon >= 0) { username = creds.slice(0, colon); password = creds.slice(colon + 1); }
    else username = creds;
    try { username = decodeURIComponent(username); } catch (e) {}
    try { password = decodeURIComponent(password); } catch (e) {}
  }
  let host, portStr;
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    host = s.slice(1, end);
    portStr = s[end + 1] === ":" ? s.slice(end + 2) : "";
  } else {
    const colon = s.lastIndexOf(":");
    if (colon < 0) return null;
    host = s.slice(0, colon);
    portStr = s.slice(colon + 1);
  }
  const port = parseInt(portStr, 10);
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  if (!type) type = "http"; // bare host:port default: HTTP CONNECT
  return {
    type: type.startsWith("socks") ? (type === "socks5h" ? "socks5h" : "socks5") : "http",
    host, port, username, password,
    label: `${host}:${port}`,
  };
}

let _rr = 0;
function pickProxy(proxies) {
  if (!proxies.length) return null;
  const p = proxies[_rr % proxies.length];
  _rr += 1;
  return p;
}

// ─── Tunnelling ─────────────────────────────────────────────────────────
// forwardViaChain(spec, env) → { response, via }
//  - No chain configured → plain fetch (previous behaviour, kept intact).
//  - Chain configured → TCP socket to the proxy, CONNECT/SOCKS5 handshake,
//    TLS upgrade to the upstream host, then one HTTP/1.1 request over it.
async function forwardViaChain(spec, env) {
  // Subscription config (BPB-style VLESS/VMess over WS, or plain tcp+tls)
  // wins over everything: cfrouter sends the rotated config per request.
  if (spec.config && typeof spec.config === "object" && spec.config.host) {
    return forwardViaConfig(spec, env);
  }
  // Per-request chain (set by cfrouter in chain mode) wins over the
  // relay-wide CHAIN_PROXY env. spec.chain is a comma-separated list.
  const proxies = cachedChainProxies(spec.chain || env.CHAIN_PROXY);
  if (!proxies.length) {
    const init = { method: (spec.method || "GET").toUpperCase(), headers: spec.headers || {}, redirect: "follow" };
    if (init.method !== "GET" && init.method !== "HEAD" && spec.body != null) init.body = spec.body;
    const response = await fetch(spec.url, init);
    return { response, via: "direct" };
  }

  const target = new URL(spec.url);
  const host = target.hostname;
  const port = target.port ? parseInt(target.port, 10) : 443;
  const proxy = pickProxy(proxies);

  const socket = await openTunnel(proxy, host, port);
  // TLS over the tunnel. allowHalfOpen keeps streaming responses intact.
  const tls = socket.startTls(host, { expectedSNI: host });
  return { response: await httpOverSocket(tls, spec, target), via: `chain:${proxy.label}` };
}

async function openTunnel(proxy, dstHost, dstPort) {
  const socket = connect({ hostname: proxy.host, port: proxy.port });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  // Leftover bytes: a single proxy reply read can overshoot into bytes that
  // belong to the TLS handshake. Everything read past the handshake marker
  // is buffered here and handed to the TLS layer via a passthrough stream
  // below. startTls() needs a locked-free readable, so we never release
  // mid-flight: we read the handshake through this one reader, then pipe
  // the buffered prefix + remaining socket bytes into a TransformStream and
  // startTls over THAT stream's readable side via a fresh socket-like pair.
  //
  // Simpler equivalent used here: after the handshake we do NOT use
  // startTls on this socket. Instead we keep the plain socket's streams and
  // let the caller wrap bytes — but TLS requires startTls. Cloudflare's
  // Socket.startTls() works on a socket whose streams were locked and
  // released (locks are per-read/write call, readers must be released
  // first). So: finish handshake, release both locks, drain any buffered
  // overshoot is impossible after release — therefore reads below are
  // sized to NEVER overshoot: readExact stops at n bytes by slicing inside
  // the chunk, and any remainder is kept in `pushback`.
  let pushback = new Uint8Array(0);
  async function readExact(n) {
    const chunks = [pushback];
    let got = pushback.length;
    pushback = new Uint8Array(0);
    while (got < n) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
    }
    // Total may exceed n if the last chunk overshot: keep the tail.
    let total = 0;
    for (const c of chunks) total += c.length;
    const buf = new Uint8Array(total);
    let off = 0;
    for (const c of chunks) { buf.set(c, off); off += c.length; }
    if (total > n) pushback = buf.slice(n);
    return buf.slice(0, n);
  }
  async function readUntil(marker) {
    const enc = new TextEncoder();
    const needle = enc.encode(marker);
    let buf = pushback;
    pushback = new Uint8Array(0);
    while (buf.length < 16384) {
      outer: for (let i = 0; i + needle.length <= buf.length; i++) {
        for (let j = 0; j < needle.length; j++) if (buf[i + j] !== needle[j]) continue outer;
        pushback = buf.slice(i + needle.length);
        return buf.slice(0, i + needle.length);
      }
      const { done, value } = await reader.read();
      if (done) break;
      buf = concatBytes(buf, value);
    }
    return buf;
  }

  try {
    if (proxy.type === "http") {
      let req = `CONNECT ${dstHost}:${dstPort} HTTP/1.1\r\nHost: ${dstHost}:${dstPort}\r\n`;
      if (proxy.username) {
        const cred = b64(`${proxy.username}:${proxy.password}`);
        req += `Proxy-Authorization: Basic ${cred}\r\n`;
      }
      req += "Proxy-Connection: keep-alive\r\n\r\n";
      await writer.write(new TextEncoder().encode(req));
      const head = new TextDecoder().decode(await readUntil("\r\n\r\n"));
      if (!/^HTTP\/1\.[01] 200\b/.test(head)) {
        throw new Error(`chain CONNECT refused: ${head.split("\r\n")[0] || "empty reply"}`);
      }
    } else {
      // SOCKS5 (RFC 1928). socks5h = remote DNS (we send the hostname).
      const methods = proxy.username ? [0x00, 0x02] : [0x00];
      await writer.write(new Uint8Array([0x05, methods.length, ...methods]));
      const sel = await readExact(2);
      if (sel[0] !== 0x05) throw new Error("chain SOCKS5: bad greeting reply");
      if (sel[1] === 0x02) {
        if (!proxy.username) throw new Error("chain SOCKS5: auth required but no credentials set");
        const u = new TextEncoder().encode(proxy.username);
        const p = new TextEncoder().encode(proxy.password || "");
        const auth = new Uint8Array(3 + u.length + p.length);
        auth[0] = 0x01; auth[1] = u.length; auth.set(u, 2); auth[2 + u.length] = p.length; auth.set(p, 3 + u.length);
        await writer.write(auth);
        const ar = await readExact(2);
        if (ar[1] !== 0x00) throw new Error(`chain SOCKS5: auth rejected (status ${ar[1]})`);
      } else if (sel[1] !== 0x00) {
        throw new Error(`chain SOCKS5: no acceptable method (${sel[1]})`);
      }
      const hostBytes = new TextEncoder().encode(dstHost);
      const isIPv6 = dstHost.includes(":");
      const addr = new Uint8Array([0x05, 0x01, 0x00, isIPv6 ? 0x04 : 0x03, ...(isIPv6 ? ipv6Bytes(dstHost) : [hostBytes.length, ...hostBytes]), (dstPort >> 8) & 0xff, dstPort & 0xff]);
      await writer.write(addr);
      const rep = await readExact(4);
      if (rep[1] !== 0x00) throw new Error(`chain SOCKS5: connect refused (reply ${rep[1]})`);
      const atyp = rep[3];
      if (atyp === 0x01) await readExact(6);
      else if (atyp === 0x03) { const l = await readExact(1); await readExact(l[0] + 2); }
      else if (atyp === 0x04) await readExact(18);
    }
  } catch (e) {
    try { writer.releaseLock(); } catch (_) {}
    try { reader.releaseLock(); } catch (_) {}
    try { socket.close(); } catch (_) {}
    throw e;
  }
  try { writer.releaseLock(); } catch (_) {}
  try { reader.releaseLock(); } catch (_) {}
  // pushback holds any bytes read past the handshake (rare: a proxy that
  // pipelines). startTls cannot consume them, so if present we must not
  // silently drop them — fail loudly instead of corrupting the TLS stream.
  if (pushback.length) {
    try { socket.close(); } catch (_) {}
    throw new Error("chain tunnel: proxy sent bytes past handshake (unexpected); refusing to corrupt TLS stream");
  }
  return socket;
}

function ipv6Bytes(host) {
  // Minimal IPv6 expansion for literal addresses (proxies rarely need it;
  // hostnames go through the domain form above).
  try {
    const parts = host.split("::");
    const head = parts[0] ? parts[0].split(":") : [];
    const tail = parts[1] ? parts[1].split(":") : [];
    const missing = 8 - head.length - tail.length;
    const groups = [...head, ...Array(Math.max(0, missing)).fill("0"), ...tail];
    const out = new Uint8Array(16);
    groups.slice(0, 8).forEach((g, i) => {
      const v = parseInt(g || "0", 16) || 0;
      out[i * 2] = (v >> 8) & 0xff;
      out[i * 2 + 1] = v & 0xff;
    });
    return out;
  } catch (e) { return new Uint8Array(16); }
}

function b64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

// One HTTP/1.1 request over an established (TLS) socket; response streamed
// back as a web Response. Content-Length bodies are passed through; chunked
// upstream replies are dechunked by the Response constructor via a
// TransformStream-free approach: we simply pipe the socket and let the
// caller read — but HTTP framing must be parsed. We parse headers, then
// stream the body honouring Content-Length / chunked / close semantics.
async function httpOverSocket(socket, spec, target) {
  const method = (spec.method || "GET").toUpperCase();
  const path = `${target.pathname || "/"}${target.search || ""}`;
  const headers = new Headers(spec.headers || {});
  // Framing headers describe the relay-visible body, not the wire body.
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("connection");
  const lines = [`${method} ${path} HTTP/1.1`, `Host: ${target.host}`];
  headers.forEach((v, k) => lines.push(`${k}: ${v}`));
  let bodyBytes = null;
  if (method !== "GET" && method !== "HEAD" && spec.body != null) {
    bodyBytes = typeof spec.body === "string" ? new TextEncoder().encode(spec.body) : spec.body;
    lines.push(`Content-Length: ${bodyBytes.length}`);
  }
  lines.push("Connection: close", "", "");
  const headText = lines.join("\r\n");

  const writer = socket.writable.getWriter();
  await writer.write(new TextEncoder().encode(headText));
  if (bodyBytes) await writer.write(bodyBytes);
  writer.releaseLock();

  const reader = socket.readable.getReader();
  // Read headers first.
  const dec = new TextDecoder();
  let buf = "";
  let raw = new Uint8Array(0);
  while (!buf.includes("\r\n\r\n")) {
    const { done, value } = await reader.read();
    if (done) break;
    raw = concatBytes(raw, value);
    buf = dec.decode(raw, { stream: true });
    if (raw.length > 65536) break;
  }
  const splitAt = buf.indexOf("\r\n\r\n");
  const head = splitAt >= 0 ? buf.slice(0, splitAt) : buf;
  const statusLine = head.split("\r\n")[0] || "";
  const statusMatch = statusLine.match(/^HTTP\/1\.[01] (\d{3})/);
  const status = statusMatch ? parseInt(statusMatch[1], 10) : 502;
  const respHeaders = new Headers();
  for (const line of head.split("\r\n").slice(1)) {
    const c = line.indexOf(":");
    if (c > 0) respHeaders.set(line.slice(0, c).trim(), line.slice(c + 1).trim());
  }
  // Leftover bytes after headers belong to the body. Locate the header
  // terminator in the raw bytes (decoded-text offsets break on binary).
  let rest = new Uint8Array(0);
  if (splitAt >= 0) {
    let at = -1;
    for (let i = 0; i + 3 < raw.length; i++) {
      if (raw[i] === 13 && raw[i + 1] === 10 && raw[i + 2] === 13 && raw[i + 3] === 10) { at = i + 4; break; }
    }
    if (at > 0) rest = raw.slice(at);
  }
  const contentLength = parseInt(respHeaders.get("content-length") || "", 10);
  const isChunked = /chunked/i.test(respHeaders.get("transfer-encoding") || "");
  respHeaders.delete("transfer-encoding");
  respHeaders.delete("connection");

  const stream = new ReadableStream({
    async start(controller) {
      let pending = rest;
      const push = (bytes) => { if (bytes && bytes.length) controller.enqueue(bytes); };
      if (isChunked) {
        // Dechunk incrementally.
        let carry = pending;
        const dec2 = new TextDecoder();
        let textBuf = "";
        let need = null; // bytes remaining in current chunk
        let mode = "size";
        const feed = (bytes) => {
          textBuf += dec2.decode(bytes, { stream: true });
          while (true) {
            if (mode === "size") {
              const idx = textBuf.indexOf("\r\n");
              if (idx < 0) return;
              const size = parseInt(textBuf.slice(0, idx), 16);
              textBuf = textBuf.slice(idx + 2);
              if (!size) { mode = "trailer"; return; }
              need = size; mode = "data";
            } else if (mode === "data") {
              if (textBuf.length === 0) return;
              const take = Math.min(need, textBuf.length);
              push(new TextEncoder().encode(textBuf.slice(0, take)));
              textBuf = textBuf.slice(take);
              need -= take;
              if (need === 0) { mode = "crlf"; }
            } else if (mode === "crlf") {
              if (textBuf.length < 2) return;
              textBuf = textBuf.slice(2); mode = "size";
            } else return;
          }
        };
        if (carry.length) feed(carry);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            feed(value);
            if (mode === "trailer") break;
          }
        } catch (e) { /* stream error surfaces as truncated body */ }
      } else if (Number.isFinite(contentLength)) {
        let remaining = contentLength;
        if (pending.length) { const take = pending.slice(0, remaining); push(take); remaining -= take.length; }
        try {
          while (remaining > 0) {
            const { done, value } = await reader.read();
            if (done) break;
            const take = value.slice(0, remaining);
            push(take);
            remaining -= take.length;
          }
        } catch (e) {}
      } else {
        push(pending);
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            push(value);
          }
        } catch (e) {}
      }
      controller.close();
      try { reader.releaseLock(); } catch (_) {}
      try { socket.close(); } catch (_) {}
    },
    cancel() {
      try { socket.close(); } catch (_) {}
    },
  });

  return new Response(stream, { status, headers: respHeaders });
}

function concatBytes(a, b) {
  if (!a.length) return b;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

// ─── Subscription config forwarding (VLESS/VMess over WS, tcp+tls) ──────
// The relay is itself a Worker, so it can open a client WebSocket to the
// config's host:port+path (BPB configs are vless+ws+tls) and speak the
// proxy protocol inside it — the same role BPB's server plays, reversed.
// For tcp+tls configs we dial the host directly with TLS and write the
// proxy header (VLESS/Trojan) before the HTTP request.
async function forwardViaConfig(spec, env) {
  const cfg = spec.config;
  const target = new URL(spec.url);
  const dstHost = target.hostname;
  const dstPort = target.port ? parseInt(target.port, 10) : 443;
  const via = `config:${cfg.proto || "vless"}:${cfg.host}:${cfg.port}`;

  if ((cfg.network || "tcp").toLowerCase() === "ws") {
    return { response: await forwardViaWsConfig(cfg, spec, target), via };
  }
  if ((cfg.network || "tcp").toLowerCase() === "tcp") {
    return { response: await forwardViaTcpConfig(cfg, spec, target), via };
  }
  throw new Error(`config ${cfg.name || cfg.host} uses unsupported network "${cfg.network}" (only ws/tcp)`);
}

function wsConfigUrl(cfg) {
  const host = cfg.wsHost || cfg.host;
  const port = cfg.port || 443;
  const path = cfg.wsPath || "/";
  const scheme = (cfg.security === "tls" || cfg.port === 443) ? "wss" : "ws";
  return `${scheme}://${host}:${port}${path.startsWith("/") ? path : "/" + path}`;
}

async function forwardViaWsConfig(cfg, spec, target) {
  const wsUrl = wsConfigUrl(cfg);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`config WS connect timeout: ${wsUrl}`)), 15000);
    ws.addEventListener("open", () => { clearTimeout(t); resolve(); }, { once: true });
    ws.addEventListener("error", (e) => { clearTimeout(t); reject(new Error(`config WS connect failed: ${wsUrl}`)); }, { once: true });
  });

  const dstHost = target.hostname;
  const dstPort = target.port ? parseInt(target.port, 10) : 443;
  const payload = await buildProxyPayload(cfg, dstHost, dstPort, spec, target);
  const chunks = [];
  let resolveDone, rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  ws.addEventListener("message", (ev) => {
    const data = ev.data;
    if (data instanceof ArrayBuffer) chunks.push(new Uint8Array(data));
    else if (ArrayBuffer.isView(data)) chunks.push(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    else chunks.push(new TextEncoder().encode(String(data)));
  });
  ws.addEventListener("close", () => resolveDone(), { once: true });
  ws.addEventListener("error", (e) => rejectDone(new Error("config WS error during transfer")), { once: true });

  ws.send(payload);
  // HTTP request/response framing is handled inside buildProxyPayload's
  // stream: the proxy returns raw HTTP bytes; we collect then parse.
  // Timeout guard so a hung proxy cannot pin the worker.
  const collected = await Promise.race([
    collectWs(chunks, ws, done),
    new Promise((_, rej) => setTimeout(() => rej(new Error("config WS transfer timeout (60s)")), 60000)),
  ]);
  try { ws.close(); } catch (_) {}
  return responseFromHttpBytes(collected);
}

async function collectWs(chunks, ws, done) {
  // Wait until the HTTP message is complete (we requested Connection: close
  // semantics by framing in buildProxyPayload), then close.
  const start = Date.now();
  while (Date.now() - start < 55000) {
    const total = chunks.reduce((a, c) => a + c.length, 0);
    if (total > 0 && httpMessageComplete(concatChunks(chunks))) break;
    await new Promise(r => setTimeout(r, 50));
    if (ws.readyState === 3) break;
  }
  return concatChunks(chunks);
}

function concatChunks(chunks) {
  const total = chunks.reduce((a, c) => a + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function httpMessageComplete(bytes) {
  const text = new TextDecoder().decode(bytes.slice(0, Math.min(bytes.length, 65536)));
  const headEnd = text.indexOf("\r\n\r\n");
  if (headEnd < 0) return false;
  const head = text.slice(0, headEnd);
  const cl = head.match(/content-length:\s*(\d+)/i);
  if (cl) {
    const bodyStart = headEnd + 4;
    return bytes.length - byteOffsetOf(text, bodyStart) >= parseInt(cl[1], 10);
  }
  if (/transfer-encoding:\s*chunked/i.test(head)) return /\r\n0\r\n\r\n$/.test(text.slice(-16));
  return false; // close-delimited: rely on WS close / timeout
}
function byteOffsetOf(text, charIdx) { return new TextEncoder().encode(text.slice(0, charIdx)).length; }

// Build: [proxy header][HTTP request]. The proxy strips its header and
// forwards the HTTP bytes to dstHost:dstPort as a plain TCP stream.
async function buildProxyPayload(cfg, dstHost, dstPort, spec, target) {
  const http = buildHttpRequest(spec, target);
  const header = buildProxyHeader(cfg, dstHost, dstPort);
  return concatChunks([header, http]);
}

function buildProxyHeader(cfg, dstHost, dstPort) {
  const proto = (cfg.proto || "vless").toLowerCase();
  if (proto === "trojan") {
    // Trojan: sha256(password) + CRLF + cmd(1=CONNECT) + addr + CRLF
    // (computed async by caller? keep sync-light: use hex sha256 via Subtle
    // is async — handled by trojanHeaderHex precomputed in buildProxyPayload
    // is complex; instead emit VLESS-style only and let trojan fall through
    // to tcp path. Troyan-over-WS uses the same header shape as VLESS in
    // many panels; to stay correct we require the tcp+tls trojan path.)
    throw new Error("trojan over ws needs the tcp+tls path — pick a vless ws config or a trojan tcp config");
  }
  if (proto === "vmess") {
    throw new Error("vmess needs its own AEAD handshake — not tunnelled by this relay (listed for visibility only)");
  }
  // VLESS: version(0) + uuid(16) + optlen(0) + cmd(1=TCP) + port(BE16) + atyp + addr
  const uuidBytes = uuidToBytes(cfg.uuid || "");
  const atyp = dstHost.includes(":") ? 0x03 : (/^\d+\.\d+\.\d+\.\d+$/.test(dstHost) ? 0x01 : 0x02);
  let addrPart;
  if (atyp === 0x01) addrPart = new Uint8Array(dstHost.split(".").map(x => parseInt(x, 10) || 0));
  else if (atyp === 0x03) addrPart = ipv6Bytes(dstHost);
  else { const b = new TextEncoder().encode(dstHost); addrPart = new Uint8Array([b.length, ...b]); }
  const head = new Uint8Array(1 + 16 + 1 + 1 + 2 + 1 + addrPart.length);
  let o = 0;
  head[o++] = 0x00; // version
  head.set(uuidBytes, o); o += 16;
  head[o++] = 0x00; // opt length
  head[o++] = 0x01; // command TCP
  head[o++] = (dstPort >> 8) & 0xff; head[o++] = dstPort & 0xff;
  head[o++] = atyp;
  head.set(addrPart, o);
  return head;
}

function uuidToBytes(uuid) {
  const hex = String(uuid || "").replace(/-/g, "").toLowerCase();
  const out = new Uint8Array(16);
  if (!/^[0-9a-f]{32}$/.test(hex)) return out;
  for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

// Plain tcp+tls config: dial host directly, TLS with SNI=dst, write
// [proxy header][HTTP]. Trojan supported here (header per spec).
async function forwardViaTcpConfig(cfg, spec, target) {
  const dstHost = target.hostname;
  const dstPort = target.port ? parseInt(target.port, 10) : 443;
  const socket = connect({ hostname: cfg.host, port: cfg.port || 443 });
  const tls = socket.startTls(cfg.host, { expectedSNI: cfg.host });
  let header;
  if ((cfg.proto || "").toLowerCase() === "trojan") {
    const hash = await sha256Hex(cfg.uuid || "");
    const enc = new TextEncoder();
    const addr = `${dstHost}:${dstPort}`;
    header = concatChunks([enc.encode(hash + "\r\n\x01"), enc.encode(addr), enc.encode("\r\n")]);
  } else if ((cfg.proto || "").toLowerCase() === "vless") {
    header = buildProxyHeader(cfg, dstHost, dstPort);
  } else {
    throw new Error(`config proto "${cfg.proto}" is not tunnelled over tcp (only vless/trojan)`);
  }
  const writer = tls.writable.getWriter();
  await writer.write(header);
  await writer.write(buildHttpRequest(spec, target));
  writer.releaseLock();
  return readHttpResponse(tls);
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

function buildHttpRequest(spec, target) {
  const method = (spec.method || "GET").toUpperCase();
  const path = `${target.pathname || "/"}${target.search || ""}`;
  const headers = new Headers(spec.headers || {});
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("connection");
  const lines = [`${method} ${path} HTTP/1.1`, `Host: ${target.host}`];
  headers.forEach((v, k) => lines.push(`${k}: ${v}`));
  let bodyBytes = null;
  if (method !== "GET" && method !== "HEAD" && spec.body != null) {
    bodyBytes = typeof spec.body === "string" ? new TextEncoder().encode(spec.body) : spec.body;
    lines.push(`Content-Length: ${bodyBytes.length}`);
  }
  lines.push("Connection: close", "", "");
  const parts = [new TextEncoder().encode(lines.join("\r\n"))];
  if (bodyBytes) parts.push(bodyBytes);
  return concatChunks(parts);
}

// Read a full HTTP response from a TLS socket (for tcp configs). Reuses the
// same framing rules as httpOverSocket but collects instead of streaming.
async function readHttpResponse(socket) {
  const reader = socket.readable.getReader();
  const chunks = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      if (httpMessageComplete(concatChunks(chunks))) break;
    }
  } catch (e) {}
  try { reader.releaseLock(); } catch (_) {}
  try { socket.close(); } catch (_) {}
  return responseFromHttpBytes(concatChunks(chunks));
}

function responseFromHttpBytes(bytes) {
  const text = new TextDecoder().decode(bytes.slice(0, Math.min(bytes.length, 65536)));
  const headEnd = text.indexOf("\r\n\r\n");
  if (headEnd < 0) throw new Error("config tunnel: no HTTP response from upstream");
  const head = text.slice(0, headEnd);
  const statusMatch = head.split("\r\n")[0].match(/^HTTP\/1\.[01] (\d{3})/);
  const status = statusMatch ? parseInt(statusMatch[1], 10) : 502;
  const headers = new Headers();
  for (const line of head.split("\r\n").slice(1)) {
    const c = line.indexOf(":");
    if (c > 0) headers.set(line.slice(0, c).trim(), line.slice(c + 1).trim());
  }
  // Body offset in BYTES:
  let bodyAt = -1;
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) { bodyAt = i + 4; break; }
  }
  let body = bodyAt >= 0 ? bytes.slice(bodyAt) : new Uint8Array(0);
  if (/chunked/i.test(headers.get("transfer-encoding") || "")) {
    body = dechunk(body);
    headers.delete("transfer-encoding");
  }
  headers.delete("connection");
  headers.delete("content-length");
  return new Response(body, { status, headers });
}

function dechunk(bytes) {
  const dec = new TextDecoder();
  let text = dec.decode(bytes);
  const out = [];
  while (true) {
    const idx = text.indexOf("\r\n");
    if (idx < 0) break;
    const size = parseInt(text.slice(0, idx), 16);
    if (!size || Number.isNaN(size)) break;
    text = text.slice(idx + 2);
    out.push(new TextEncoder().encode(text.slice(0, size)));
    text = text.slice(size + 2);
  }
  return concatChunks(out);
}

function stripFraming(headers) {
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("transfer-encoding");
  headers.delete("connection");
  return headers;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ─── IP probe (through the chain, like /forward) ────────────────────────
// Asks a public IP-echo service what it sees. When a chain is configured
// the echo is reached THROUGH the chain, so this reports exactly the
// egress identity upstreams attribute to relayed calls.
async function ipProbe(request, env, probeConfig) {
  const self = {
    colo: request.cf?.colo || null,
    country: request.cf?.country || null,
  };
  const proxies = cachedChainProxies(env.CHAIN_PROXY);
  const attempts = [
    {
      name: "ipwho.is",
      url: "https://ipwho.is/",
      parse: d => ({
        ip: d.ip || null,
        country: d.country_code || null,
        country_name: d.country || null,
        region: d.region || null,
        city: d.city || null,
        asn: d.connection?.asn ? `AS${d.connection.asn}` : null,
        isp: d.connection?.org || d.connection?.isp || null,
      }),
      ok: d => d && d.success !== false && !!d.ip,
    },
    {
      name: "api.country.is",
      url: "https://api.country.is/",
      parse: d => ({ ip: d.ip || null, country: d.country || null }),
      ok: d => d && !!d.ip,
    },
  ];

  const errors = [];
  for (const a of attempts) {
    try {
      const spec = { url: a.url, method: "GET", headers: { "User-Agent": "cfrouter-relay/ip-probe" }, body: null, config: probeConfig || undefined };
      const { response, via } = await forwardViaChain(spec, env);
      if (!response.ok) { errors.push(`${a.name}: HTTP ${response.status} via ${via}`); continue; }
      const d = await response.json();
      if (!a.ok(d)) { errors.push(`${a.name}: unexpected payload via ${via}`); continue; }
      return json({ ok: true, source: a.name, via, egress: a.parse(d), relay: self });
    } catch (e) {
      errors.push(`${a.name}: ${e.message || e}`);
    }
  }

  try {
    const spec = { url: "https://icanhazip.com/", method: "GET", headers: { "User-Agent": "cfrouter-relay/ip-probe" }, body: null, config: probeConfig || undefined };
    const { response, via } = await forwardViaChain(spec, env);
    if (response.ok) {
      const ip = (await response.text()).trim();
      if (ip) return json({ ok: true, source: "icanhazip.com", via, egress: { ip }, relay: self, note: "geo unavailable from this source" });
      errors.push("icanhazip.com: empty body");
    } else {
      errors.push(`icanhazip.com: HTTP ${response.status}`);
    }
  } catch (e) {
    errors.push(`icanhazip.com: ${e.message || e}`);
  }

  return json({ ok: false, relay: self, chain: proxies.length ? proxies.map(p => p.label).join(",") : "direct", errors }, 502);
}
