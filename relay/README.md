# cfrouter-relay — egress-by-country relays (Cloudflare-only)

63 countries are wired up — every country Cloudflare can be hinted toward via an
AWS/GCP/Azure placement region that has (or is nearest to) a Cloudflare datacenter.
Each `relay/wrangler.<cc>.toml` deploys the same tiny forwarding Worker (`src/relay.js`)
under its own name, pinned by that region's placement hint:

| Worker | Country (city/colo) | Placement region | Confidence |
|---|---|---|---|
| `cfrouter-relay-it` | Italy (Milan/MXP) | `gcp:europe-west8` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-fr` | France (Paris/CDG) | `gcp:europe-west9` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-gb` | United Kingdom (London/LHR) | `gcp:europe-west2` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-us` | United States (N. Virginia/IAD) | `aws:us-east-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-de` | Germany (Frankfurt/FRA) | `aws:eu-central-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-nl` | Netherlands (Amsterdam/AMS) | `gcp:europe-west4` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-ie` | Ireland (Dublin/DUB) | `aws:eu-west-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-es` | Spain (Madrid/MAD) | `aws:eu-south-2` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-pl` | Poland (Warsaw/WAW) | `azure:polandcentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-se` | Sweden (Stockholm/ARN) | `azure:swedencentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ch` | Switzerland (Zurich/ZRH) | `aws:eu-central-2` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-be` | Belgium (Brussels/BRU) | `gcp:europe-west1` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-at` | Austria (Vienna/VIE) | `aws:eu-central-2` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-cz` | Czechia (Prague/PRG) | `aws:eu-central-2` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-hu` | Hungary (Budapest/BUD) | `aws:eu-central-2` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-pt` | Portugal (Lisbon/LIS) | `azure:portugaleast` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-gr` | Greece (Athens/ATH) | `azure:greececentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ro` | Romania (Bucharest/OTP) | `azure:romaniacentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-bg` | Bulgaria (Sofia/SOF) | `gcp:europe-west3` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-hr` | Croatia (Zagreb/ZAG) | `gcp:europe-west3` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-si` | Slovenia (Ljubljana/LJU) | `gcp:europe-west3` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-sk` | Slovakia (Bratislava/BTS) | `gcp:europe-west3` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-rs` | Serbia (Belgrade/BEG) | `gcp:europe-west3` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-ua` | Ukraine (Kyiv/IEV) | `azure:europenorth` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-ee` | Estonia (Tallinn/TLL) | `azure:europenorth` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-lv` | Latvia (Riga/RIX) | `azure:europenorth` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-lt` | Lithuania (Vilnius/VNO) | `azure:europenorth` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-fi` | Finland (Helsinki/HEL) | `azure:finlandcentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-dk` | Denmark (Copenhagen/CPH) | `azure:denmarkeast` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-no` | Norway (Oslo/OSL) | `azure:norwayeast` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-is` | Iceland (Reykjavik/KEF) | `azure:westeurope` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-tr` | Türkiye (Istanbul/IST) | `azure:turkeycentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-il` | Israel (Tel Aviv/TLV) | `aws:il-central-1` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ae` | UAE (Dubai/DXB) | `aws:me-central-1` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-qa` | Qatar (Doha/DOH) | `gcp:me-central1` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-sa` | Saudi Arabia (Riyadh/RUH) | `gcp:me-central2` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-eg` | Egypt (Cairo/CAI) | `azure:egyptcentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ng` | Nigeria (Lagos/LOS) | `azure:southafricanorth` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-ke` | Kenya (Nairobi/NBO) | `aws:af-south-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-za` | South Africa (Johannesburg/JNB) | `aws:af-south-1` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ma` | Morocco (Casablanca/CMN) | `aws:eu-south-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-in` | India (Mumbai/BOM) | `aws:ap-south-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-jp` | Japan (Tokyo/NRT) | `aws:ap-northeast-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-sg` | Singapore (Singapore/SIN) | `aws:ap-southeast-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-au` | Australia (Sydney/SYD) | `aws:ap-southeast-2` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-kr` | South Korea (Seoul/ICN) | `aws:ap-northeast-2` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-cn` | China (Shanghai/PVG) | `azure:chinaeast2` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-tw` | Taiwan (Taipei/TPE) | `azure:eastasia` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-hk` | Hong Kong (Hong Kong/HKG) | `gcp:asia-east2` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-my` | Malaysia (Kuala Lumpur/KUL) | `azure:malaysiawest` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-id` | Indonesia (Jakarta/CGK) | `aws:ap-southeast-3` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-th` | Thailand (Bangkok/BKK) | `aws:ap-southeast-7` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-vn` | Vietnam (Hanoi/HAN) | `azure:vietnamcentral` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ph` | Philippines (Manila/MNL) | `azure:southeastasia` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-nz` | New Zealand (Auckland/AKL) | `azure:newzealandnorth` | city — cloud region in-country; colo may be a nearer city |
| `cfrouter-relay-ca` | Canada (Toronto/YYZ) | `azure:canadacentral` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-mx` | Mexico (Mexico City/MEX) | `azure:mexicocentral` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-br` | Brazil (São Paulo/GRU) | `aws:sa-east-1` | high — region in-country + CF colo in same city (still verify) |
| `cfrouter-relay-ar` | Argentina (Buenos Aires/EZE) | `aws:sa-east-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-cl` | Chile (Santiago/SCL) | `aws:sa-east-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-co` | Colombia (Bogotá/BOG) | `aws:sa-east-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-pe` | Peru (Lima/LIM) | `aws:sa-east-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |
| `cfrouter-relay-uy` | Uruguay (Montevideo/MVD) | `aws:sa-east-1` | region — multi-country hint — MAY LAND IN A NEIGHBOUR |

> **Placement is a hint, not a pin.** Cloudflare maps the region to its lowest-latency
> datacenter and re-balances at high volume. The colo above is a *claim* — always verify
> with the admin **🧪 Test relays** button (it reports the colo/country the relay itself
> observed in `request.cf`) before trusting a country. Rows marked `region` use a
> multi-country cloud region and may run in a neighbour country.

cfrouter calls the selected relay over a Service Binding, so the relay's outbound
`fetch()` leaves from its placement region — the upstream provider sees that colo
instead of the main Worker's.

## Deploy (only the countries you tick in the admin)

```bash
SECRET=<a-long-random-value>   # SAME value everywhere

# per country you use:
npx wrangler deploy -c relay/wrangler.de.toml
npx wrangler secret put RELAY_TOKEN -c relay/wrangler.de.toml   # paste $SECRET

# main Worker:
npx wrangler secret put EGRESS_RELAY_TOKEN                       # paste $SECRET
# uncomment the matching [[services]] blocks in ../wrangler.toml, then:
npx wrangler deploy
```

## Enable per provider

Provider page → **Egress Country**: toggle on, tick countries (grouped by region, each
chip shows its expected colo + confidence), set "rotate every N calls" (default 100).
Rotation follows the order countries are listed in `EGRESS_NODES`, counted in D1
(`egress_usage`), so it survives cold starts. Unbound/disabled relay ⇒ direct `fetch()`
— the toggle can never take a provider down by itself.

## Verifying the egress IP (do this before trusting a country)

Two different checks, two different questions:

| Check | Button | Question it answers |
|---|---|---|
| Placement | 🧪 Test relays (`GET /health`) | *Where does the relay execute?* (`request.cf` of the relay itself) |
| Egress identity | 🌐 Probe egress IP (`GET /ip-probe`) | *Which IP/country/ASN does an outside service attribute to this relay?* |

The second is the one a rate limiter keys on. The relay fetches a public
IP-echo service (`ipwho.is`, falling back to `api.country.is` / `icanhazip.com`)
and reports the IP, country, city, region, ASN and ISP it is seen from. A
`✓ MATCH` means the echo geo, the relay's placement and the label agree.
`✗ MISMATCH` means the echo sees a different country than the label — trust
the echo, relabel, or pick another country. An old relay binary without
`/ip-probe` answers 404; redeploy that relay.

### "Network rate limit reached" (HTTP 429) — what it means here

Workers share Cloudflare egress IPs with other tenants, so a provider's
per-IP limit can be exhausted by *other people's* traffic from the same colo
IP. Country rotation changes the IP, but relay IPs are still shared — there
is no dedicated-IP option on Workers. `egressFetch` now fails over within the
same request: on 429/408/425/5xx it retries the next ticked country (max 3
attempts), and stamps `x-egress-attempts: IT,FR` on the response so you can
see which countries were tried. Other statuses (400/401/403/404) are *not*
retried — they are about the request/credentials, not the source IP.

Every proxied response also tells you what actually happened:

- `x-egress-attempts: IT` — served by the Italy relay (no retry needed)
- `x-egress-attempts: IT,FR` — Italy 429'd, France served it
- `x-egress-warning: egress on but no binding deployed for: DE …` — ticked
  countries with no binding/token went direct *deliberately and visibly*,
  instead of silently pretending the relay was used
- `x-relay-egress: IT/MXP` — stamped by the relay that served the call

If the probe shows `✓ MATCH` but a provider still 429s from every country,
the limit is keyed on the API key/account, not the IP — rotation cannot help
there; rotate keys instead.

## Dashboard-only bootstrap (no `wrangler deploy` available)

Placement cannot be set in the dashboard editor, and a Worker cannot run
`wrangler` at runtime. But the deploy wrangler performs is just a REST call
(`PUT /accounts/{id}/workers/scripts/{name}` with the placement in the
`metadata` part), so cfrouter can do it itself once it is given permission.

One-time setup, in the dashboard for the **main** worker (`cfrouter`,
Settings → Variables, both as **Secrets**):

- `CF_API_TOKEN` — a custom API token with **Account → Workers Scripts → Edit**
  scoped to your account only (My Profile → API Tokens → Create Token).
- `CF_ACCOUNT_ID` — your Account ID (Workers & Pages overview page).

Then, on any provider page → **Egress Country** → **🚀 Bootstrap placement
(dashboard)** redeploys every ticked, bound relay with its placement region
and reads the stored placement back to prove it landed. It is idempotent
(re-running just re-PUTs the same script + placement), only touches
countries already ticked and bound for that provider, and never echoes the
token. Afterwards click **🌐 Probe egress IP** again — each country should
now show its own egress IP/country instead of one shared US IP.

The relay code sent by the bootstrap is embedded in `src/index.js`
(`RELAY_SOURCE`); keep it in sync with `relay/src/relay.js` when you edit
the relay. People with wrangler can ignore this entirely and keep using
`npx wrangler deploy -c relay/wrangler.<cc>.toml`.

## Why relays are called by public URL, not Service Binding

Placement only steers a Worker running as an **independent fetch handler**.
A Service Binding call executes on the caller's colo by default ("both
Workers run on the same thread of the same Cloudflare server"), so a bound
relay silently inherits the main Worker's country — every relay then probes
as the same US IP no matter what placement says. cfrouter therefore calls
each relay's public `*.workers.dev` URL (`https://cfrouter-relay-<cc>.workers.dev/forward`),
with the Service Binding kept only as a fallback transport. `RELAY_SUBDOMAIN`
/ `RELAY_BASE_URL` on the main worker override the derived URL when the
account subdomain is not the default form. The relay still requires
`X-Relay-Token`, so a public URL alone is not an open forwarder.

## BPB-style chain mode (recommended dashboard path)

Placement/colo routing proved unreliable from the dashboard (bound calls
stay in the caller's colo; public workers.dev routes 404 at the edge).
BPB (bia-pain-bache/BPB-Worker-Panel) solves egress differently: a raw TCP
socket (`cloudflare:sockets`) through a chain proxy / ProxyIP, so the
outbound IP is the proxy's — no placement involved. cfrouter now does the
same for its relay:

- In the provider page → **Egress Country**, set **Egress mode = ⛓️ Chain
  proxy** and paste one proxy per line, e.g. `socks5://user:pass@host:port`
  or `http://host:port` (CONNECT). Multiple lines rotate per call.
- The setting is stored **per provider** (`egress_mode`, `egress_chain_proxies`
  on `custom_providers`) and sent to the relay per request (`spec.chain`);
  the relay-wide `CHAIN_PROXY` env still works as a default.
- The relay opens `connect()` to the chain, does the CONNECT/SOCKS5
  handshake, wraps TLS, and speaks one HTTP request over it. So the
  upstream sees the chain proxy's IP/country/ASN.
- **🌐 Probe egress IP** now reports through the chain too (`via=chain:host:port`),
  which is the ground truth for rate limits.

Placement mode remains available (tick countries + Bootstrap), but chain
mode is the reliable path when you have a proxy endpoint to point at.
No chain configured ⇒ relay does a direct fetch, exactly as before.

## Subscription mode (two tabs in the provider panel)

The Egress Country card now has two tabs:

1. **🗺️ کشورهای کلودفلر (Placement)** — the original country checkboxes +
   Bootstrap placement. Unchanged.
2. **🔗 Subscription** — paste a BPB (or any vless/trojan/vmess/ss)
   subscription URL or body, click **⬇️ دریافت و استخراج**. Configs are
   listed with protocol/network/security and a usable/not-usable pill.
   Tick the ones to rotate through, optionally probe a single config (🌐),
   then **💾 ذخیره انتخاب و چرخش**.

Rotation uses the same D1 counter as countries: every
`egress_rotate_every` calls (default 100) the next selected config is used,
with 429 failover to the following config within the same request.

Usable for tunnelling: **vless+ws(+tls)** (the BPB norm — relay opens a
WebSocket to host:port+path and speaks VLESS inside it) and **vless/trojan
+tcp+tls** (direct TLS dial + proxy header). VMess and Shadowsocks are
listed for visibility but currently marked not-usable (they need their own
handshakes); the UI never lets you select a config that cannot tunnel.

Sample verified offline: the Dev.Cop BPB subscription parses to 9 configs
(3× panel-info ws/none + US/DE/GB/NL/FR ws/tls + CF-Direct), all usable.

## Consumer token lifetime limit

Each gateway API key (`/admin/tokens`) can carry a lifetime token budget
(`api_keys.token_limit`, 0 = unlimited). Set it at creation time or later
via the 🎚️ button on the Tokens page (existing usage is kept).

- Consumption is totalled in `api_key_totals` on every recorded call
  (same `normalizeUsage` numbers as `usage_summary`).
- Once `used >= limit`, further requests on all three proxy surfaces
  (`/v1/*`, `/v1/messages`, `/v1beta/*`) return `429 token_limit_exceeded`
  with the used/limit figures in the message, without reaching a provider.
  The request that crosses the limit still completes; the next is rejected.
- The Tokens page shows `used / limit` with a progress bar (amber ≥70%,
  rose ≥90%, `تمام شده` + `Limit reached` badge at the cap).
- Callers can self-check via `GET /v1/usage`, which now includes a
  `limit: {token_limit, used_tokens, remaining_tokens, exhausted}` block.
