import fs from "node:fs";

const CFG = {
  RUN_MINUTES: Number(process.env.RUN_MINUTES) > 0 ? Number(process.env.RUN_MINUTES) : 55,
  MAX_PER_DAY: 70,
  MIN_CREATOR_USD: 50, // creator must hold at least this much (also used at launch)
  MAX_FOLLOWERS: 15, // alert only if X followers are LESS than this
  WATCH_MINUTES: 20, // how long to wait for a 2nd holder to appear
  CHECK_EVERY_SEC: 25, // how often watched tokens are re-checked
  MAX_CHECKS_PER_CYCLE: 8,
  MAX_TOKEN_ACCOUNTS: 6,
  MAX_QUEUE: 300,
  KEEP_SEEN: 5000,
  KEEP_HANDLES: 3000,
  WARN_EVERY_HOURS: 6,
  SOL_USD_FALLBACK: 120, // only used if the live SOL price can't be fetched
  SUMMARY_EVERY_RUN: true, // true = Telegram summary after every run, false = only after manual runs
};
// Run length: 55 minutes by default (RUN_MINUTES above). The schedule always uses 55.

const TG_TOKEN = (process.env.TG_TOKEN || "").trim();
const TG_CHAT = (process.env.TG_CHAT || "").trim();
const HELIUS_KEY = (process.env.HELIUS_KEY || "").trim().replace(/^["']|["']$/g, "");
const PING = process.env.PING === "1";

if (!TG_TOKEN || !TG_CHAT || !HELIUS_KEY) {
  console.log("Missing TG_TOKEN, TG_CHAT or HELIUS_KEY secret");
  process.exit(1);
}

const UA = "pumpportal-scanner/1.0";
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const GT_ACCEPT = "application/json;version=20230302";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const EXCLUDE_OWNERS = new Set([SYSTEM_PROGRAM, "1nc1nerator11111111111111111111111111111111"]);

const PROJECT_WORDS = [
  "platform","protocol","infrastructure","ecosystem","defi","dex","dao",
  "launchpad","marketplace","staking","yield","liquidity","bridge","wallet",
  "sdk","api","framework","toolkit","tool","tools","dashboard","analytics",
  "bot","bots","saas","app","dapp","game","games","gaming","rpg","p2e","nft",
  "nfts","roadmap","whitepaper","utility","tokenomics","revenue","product",
  "building","developers","ai agent","ai agents","agentic","automation",
  "rwa","depin","web3","blockchain","smart contract","smart contracts",
];
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PROJECT_RE = new RegExp("\\b(" + PROJECT_WORDS.map(escRe).join("|") + ")\\b", "i");
const isProject = (t) => PROJECT_RE.test(t || "");
const RESERVED = new Set(["home","i","intent","share","search","hashtag",
  "explore","settings","login","signup","tos","privacy","messages",
  "notifications","compose","about"]);
const isAddr = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || "");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- state ----------
const STATE_FILE = "state.json";
let st = {};
try { st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {}; } catch {}
if (typeof st !== "object" || Array.isArray(st)) st = {};
const todayStr = () => new Date().toISOString().slice(0, 10);
if (st.day !== todayStr()) { st.day = todayStr(); st.count = 0; }
st.count = Number(st.count) || 0;
st.lastWarn = Number(st.lastWarn) || 0;
const seen = new Set(Array.isArray(st.seen) ? st.seen : []);
const handles = new Set(Array.isArray(st.handles) ? st.handles : []);
const watch = new Map(Array.isArray(st.watch) ? st.watch : []);
const queue = [];

// ---------- stats + rejection breakdown ----------
const stats = { events: 0, creatorOk: 0, processed: 0, watched: 0, alerts: 0 };
const rej = {};
const bump = (k) => { rej[k] = (rej[k] || 0) + 1; };

function buildReport() {
  const lines = [
    "SCAN REPORT",
    `new tokens seen: ${stats.events}`,
    `passed creator>=$${CFG.MIN_CREATOR_USD}: ${stats.creatorOk}`,
    `X profile checked: ${stats.processed}`,
    `put on watchlist: ${stats.watched}`,
    `alerts sent: ${stats.alerts}`,
    "",
    "Why tokens were rejected:",
  ];
  for (const k of Object.keys(rej).sort((a, b) => rej[b] - rej[a])) {
    lines.push(`  ${k}: ${rej[k]}`);
  }
  lines.push("", `still watching: ${watch.size}`);
  return lines.join("\n");
}

function save() {
  st.seen = [...seen].slice(-CFG.KEEP_SEEN);
  st.handles = [...handles].slice(-CFG.KEEP_HANDLES);
  st.watch = [...watch.entries()];
  fs.writeFileSync(STATE_FILE, JSON.stringify(st));
}

// ---------- helpers ----------
function xHandle(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^(www\.|mobile\.)/, "").toLowerCase();
    if (host !== "x.com" && host !== "twitter.com") return null;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts.length !== 1) return null;
    const h = parts[0];
    if (!/^[A-Za-z0-9_]{1,15}$/.test(h)) return null;
    if (RESERVED.has(h.toLowerCase())) return null;
    return h.toLowerCase();
  } catch { return null; }
}

function pickHandle(meta) {
  const t = String(meta?.twitter ?? "").trim();
  if (!t) return null;
  if (/^@?[A-Za-z0-9_]{1,15}$/.test(t)) {
    const h = t.replace(/^@/, "").toLowerCase();
    return RESERVED.has(h) ? null : h;
  }
  return xHandle(t.startsWith("http") ? t : "https://" + t);
}

async function getJson(url, opts = {}) {
  try {
    const res = await fetch(url, {
      ...opts,
      headers: { accept: "application/json", "user-agent": UA, ...(opts.headers || {}) },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    try { return { ok: true, data: await res.json() }; }
    catch { return { ok: false, status: "bad-json" }; }
  } catch { return { ok: false, status: "network" }; }
}

async function tg(text, html = true) {
  try {
    const body = { chat_id: TG_CHAT, text, disable_web_page_preview: true };
    if (html) body.parse_mode = "HTML";
    const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
    if (res.ok) return true;
    console.log("Telegram error", res.status);
  } catch { console.log("Telegram network error"); }
  return false;
}

async function warn(msg) {
  if (Date.now() - st.lastWarn < CFG.WARN_EVERY_HOURS * 3600000) return;
  if (await tg("⚠️ PumpPortal bot warning: " + esc(msg))) st.lastWarn = Date.now();
}

// ---------- SOL price ----------
let solUsd = CFG.SOL_USD_FALLBACK;
async function refreshSol() {
  const r = await getJson("https://api.coinbase.com/v2/prices/SOL-USD/spot");
  const v = parseFloat(r.data?.data?.amount);
  if (r.ok && v > 0) solUsd = v;
  else console.log("SOL price fetch failed, using", solUsd);
}

// ---------- X followers ----------
async function getFollowers(handle) {
  const res = await fetch("https://api.fxtwitter.com/" + handle, {
    headers: { accept: "application/json", "user-agent": UA },
    signal: AbortSignal.timeout(10000),
  });
  if (res.status === 404) return { gone: true };
  if (!res.ok) throw new Error("FxTwitter HTTP " + res.status);
  const data = await res.json();
  const u = data?.user;
  if (!u || typeof u.followers !== "number") throw new Error("FxTwitter bad format");
  return { followers: u.followers, bio: typeof u.description === "string" ? u.description : "" };
}

// ---------- Helius + price ----------
async function rpc(method, params) {
  const res = await fetch("https://mainnet.helius-rpc.com/?api-key=" + HELIUS_KEY, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error("Helius HTTP " + res.status);
  const j = await res.json();
  if (j && j.error) throw new Error("Helius: " + String(j.error.message || "error").slice(0, 100));
  if (!j || j.result === undefined) throw new Error("Helius empty result");
  return j.result;
}

async function priceDex(mint) {
  const r = await getJson("https://api.dexscreener.com/latest/dex/tokens/" + mint);
  if (!r.ok) throw new Error("price HTTP " + r.status);
  const pairs = Array.isArray(r.data?.pairs) ? r.data.pairs : [];
  let best = null;
  for (const p of pairs) {
    if (p?.chainId !== "solana") continue;
    const price = parseFloat(p.priceUsd);
    if (!(price > 0)) continue;
    const liq = Number(p.liquidity?.usd) || 0;
    if (!best || liq > best.liq) best = { price, liq };
  }
  return best ? best.price : null;
}

async function priceGecko(mint) {
  const r = await getJson(GT + "/simple/networks/solana/token_price/" + mint,
    { headers: { accept: GT_ACCEPT } });
  if (!r.ok) {
    if (r.status === 404) return null;
    throw new Error("price HTTP " + r.status);
  }
  const tp = r.data?.data?.attributes?.token_prices;
  if (!tp || typeof tp !== "object") return null;
  const v = parseFloat(tp[mint] ?? Object.values(tp)[0]);
  return v > 0 ? v : null;
}

async function getPrice(mint) {
  for (const fn of [priceDex, priceGecko]) {
    try {
      const v = await fn(mint);
      if (v !== null) return v;
    } catch {}
  }
  return null;
}

// Returns {status: "wait" | "drop" | "alert", reason, ...}
async function checkWatch(mint, w) {
  const big = await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  const accts = (Array.isArray(big?.value) ? big.value : []).filter((a) => Number(a.amount) > 0);
  if (accts.length > CFG.MAX_TOKEN_ACCOUNTS) return { status: "drop", reason: "too_many_token_accounts" };
  if (accts.length <= 2) return { status: "wait", reason: "only_curve_and_creator" };

  const infos = await rpc("getMultipleAccounts", [
    accts.map((a) => a.address), { encoding: "jsonParsed", commitment: "confirmed" }]);
  const vals = Array.isArray(infos?.value) ? infos.value : [];
  const ownerOf = accts.map((a, i) => {
    const v = vals[i];
    if (!v) return null;
    const o = v?.data?.parsed?.info?.owner;
    if (typeof o !== "string") throw new Error("unparsed token account");
    return o;
  });
  const owners = [...new Set(ownerOf.filter(Boolean))];
  if (!owners.length) return { status: "wait", reason: "no_owners_found" };

  const oi = await rpc("getMultipleAccounts", [
    owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]);
  const ov = Array.isArray(oi?.value) ? oi.value : [];
  const isWallet = {};
  owners.forEach((o, i) => {
    const v = ov[i];
    isWallet[o] = !!v && v.owner === SYSTEM_PROGRAM && !EXCLUDE_OWNERS.has(o);
  });
  const bal = {};
  accts.forEach((a, i) => {
    const o = ownerOf[i];
    if (!o || !isWallet[o]) return;
    const amt = parseFloat(a.uiAmountString ?? a.uiAmount ?? "0") || 0;
    bal[o] = (bal[o] || 0) + amt;
  });
  const n = Object.keys(bal).length;
  if (n < 2) return { status: "wait", reason: "only_one_real_wallet" };
  if (n > 2) return { status: "drop", reason: "more_than_2_holders" };
  if (!(w.creator in bal)) return { status: "drop", reason: "creator_sold_all" };

  const price = await getPrice(mint);
  if (price === null) return { status: "wait", reason: "no_price_found" };
  const creatorUsd = bal[w.creator] * price;
  if (creatorUsd < CFG.MIN_CREATOR_USD) return { status: "wait", reason: "creator_holds_below_min" };
  return { status: "alert", holders: n, creatorUsd };
}

// ---------- new token pipeline ----------
function onEvent(msg) {
  if (!msg || msg.txType !== "create" || typeof msg.mint !== "string") return;
  stats.events++;
  lastEvent = Date.now();
  if (seen.has(msg.mint)) return bump("pre_already_seen");
  if (!isAddr(msg.mint) || !isAddr(msg.traderPublicKey)) return bump("pre_bad_address");
  if (typeof msg.solAmount !== "number") return bump("pre_no_creator_buy_amount");
  const usd = msg.solAmount * solUsd;
  if (usd < CFG.MIN_CREATOR_USD) return bump("pre_creator_buy_below_min");
  if (typeof msg.uri !== "string" || !msg.uri.startsWith("http")) return bump("pre_no_metadata_uri");
  stats.creatorOk++;
  seen.add(msg.mint);
  queue.push({ mint: msg.mint, creator: msg.traderPublicKey, uri: msg.uri, usd, t: Date.now(), tries: 0 });
  while (queue.length > CFG.MAX_QUEUE) { queue.shift(); bump("queue_overflow"); }
}

async function handleItem(it) {
  let meta;
  try {
    const r = await fetch(it.uri, { signal: AbortSignal.timeout(8000), headers: { "user-agent": UA } });
    if (!r.ok) throw new Error("meta " + r.status);
    meta = await r.json();
  } catch {
    it.tries++;
    if (it.tries < 2 && Date.now() - it.t < 5 * 60000) queue.push(it);
    else bump("meta_fetch_failed");
    return;
  }
  stats.processed++;
  const handle = pickHandle(meta);
  if (!handle) { bump("x_no_valid_twitter_link"); return; }
  if (handles.has(handle)) { bump("x_handle_already_used"); return; }
  const desc = typeof meta.description === "string" ? meta.description : "";
  if (isProject(desc)) { handles.add(handle); bump("x_project_words_in_description"); return; }
  let f;
  try { f = await getFollowers(handle); }
  catch {
    it.tries++;
    if (it.tries < 3 && Date.now() - it.t < 5 * 60000) queue.push(it);
    else bump("x_lookup_failed");
    return;
  }
  if (f.gone) { handles.add(handle); bump("x_account_not_found"); return; }
  if (f.followers >= CFG.MAX_FOLLOWERS) {
    handles.add(handle);
    const n = f.followers;
    bump(n < 50 ? "x_followers_15_to_49" : n < 200 ? "x_followers_50_to_199"
       : n < 1000 ? "x_followers_200_to_999" : "x_followers_1000_plus");
    return;
  }
  if (isProject(f.bio)) { handles.add(handle); bump("x_project_words_in_bio"); return; }
  watch.set(it.mint, {
    creator: it.creator, handle, followers: f.followers,
    bio: f.bio, desc, launchUsd: it.usd, t: Date.now(), lastCheck: 0, errs: 0,
  });
  stats.watched++;
}

let stopping = false;
async function processLoop() {
  while (!stopping) {
    const it = queue.shift();
    if (!it) { await sleep(500); continue; }
    if (Date.now() - it.t > 10 * 60000) { bump("stale_in_queue"); continue; }
    try { await handleItem(it); } catch (e) { console.log("item error"); }
    await sleep(250);
  }
}

let heliusPausedUntil = 0;
async function watchLoop() {
  while (!stopping) {
    await sleep(CFG.CHECK_EVERY_SEC * 1000);
    if (stopping) break;
    if (Date.now() < heliusPausedUntil) continue;

    for (const [mint, w] of [...watch.entries()]) {
      if (Date.now() - w.t > CFG.WATCH_MINUTES * 60000) {
        bump("watch_expired_" + (w.lastWait || "never_checked"));
        watch.delete(mint);
      }
    }
    const batch = [...watch.entries()]
      .sort((a, b) => a[1].lastCheck - b[1].lastCheck)
      .slice(0, CFG.MAX_CHECKS_PER_CYCLE);

    for (const [mint, w] of batch) {
      if (stopping) break;
      w.lastCheck = Date.now();
      let res;
      try { res = await checkWatch(mint, w); }
      catch (e) {
        const msg = String(e && e.message ? e.message : "error").replace(HELIUS_KEY, "***").slice(0, 200);
        console.log("Holder check error:", msg);
        if (/40[13]|429/.test(msg)) {
          heliusPausedUntil = Date.now() + 10 * 60000;
          await warn("Holder check problem: " + msg + ". Check your Helius key and credits.");
          break;
        }
        w.errs++;
        if (w.errs >= 5) { bump("watch_dropped_after_errors"); watch.delete(mint); }
        continue;
      }
      if (res.status === "drop") { bump("watch_drop_" + res.reason); watch.delete(mint); continue; }
      if (res.status !== "alert") { w.lastWait = res.reason; continue; }

      if (st.day !== todayStr()) { st.day = todayStr(); st.count = 0; }
      if (st.count >= CFG.MAX_PER_DAY) { bump("daily_cap_reached"); watch.delete(mint); continue; }

      const lines = [
        "🆕 <b>New memecoin candidate (PumpPortal)</b>",
        `CA: <code>${esc(mint)}</code>`,
        `X: https://x.com/${w.handle}`,
        `Followers: ${w.followers}`,
        `Holders: ${res.holders} | Creator holds: $${res.creatorUsd.toFixed(0)}`,
        `Creator: <code>${esc(w.creator)}</code>`,
        `Chart: https://dexscreener.com/solana/${esc(mint)}`,
        `Pump: https://pump.fun/coin/${esc(mint)}`,
      ];
      if (w.bio) lines.push("", "Bio: " + esc(w.bio.slice(0, 120)));
      if (w.desc) lines.push("", esc(w.desc.slice(0, 200)));

      watch.delete(mint); handles.add(w.handle); st.count++;
      save();
      const ok = await tg(lines.join("\n"));
      if (!ok) { handles.delete(w.handle); st.count--; break; }
      stats.alerts++;
    }
  }
}

// ---------- websocket ----------
let ws = null, lastEvent = Date.now();
function connect() {
  if (stopping) return;
  try {
    ws = new WebSocket("wss://pumpportal.fun/api/data");
    ws.addEventListener("open", () => {
      lastEvent = Date.now();
      ws.send(JSON.stringify({ method: "subscribeNewToken" }));
      console.log("connected to PumpPortal");
    });
    ws.addEventListener("message", (ev) => {
      try { onEvent(JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data))); } catch {}
    });
    ws.addEventListener("close", () => { if (!stopping) setTimeout(connect, 3000); });
    ws.addEventListener("error", () => {});
  } catch { setTimeout(connect, 5000); }
}

// ---------- main ----------
async function main() {
  await refreshSol();
  console.log("SOL/USD", solUsd, "| running for", CFG.RUN_MINUTES, "min | watching", watch.size);
  if (PING) await tg("✅ PumpPortal bot connected. Test run started.");

  const endAt = Date.now() + CFG.RUN_MINUTES * 60000;
  connect();
  processLoop();
  watchLoop();

  let lastSave = Date.now(), lastSol = Date.now(), warnedSilent = false;
  while (Date.now() < endAt) {
    await sleep(5000);
    if (Date.now() - lastSave > 60000) { save(); lastSave = Date.now(); }
    if (Date.now() - lastSol > 600000) { await refreshSol(); lastSol = Date.now(); }
    if (Date.now() - lastEvent > 120000) {
      if (!warnedSilent && stats.events === 0) {
        warnedSilent = true;
        await warn("No events received from PumpPortal for 2 minutes.");
      }
      try { ws && ws.close(); } catch {}
      lastEvent = Date.now();
    }
  }

  stopping = true;
  try { ws && ws.close(); } catch {}
  await sleep(1500);
  save();

  const report = buildReport();
  console.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, "```\n" + report + "\n```\n");
  }
  if (PING || CFG.SUMMARY_EVERY_RUN) await tg(report, false);
  process.exit(0);
}

main().catch((e) => {
  console.log("Fatal:", String(e && e.message ? e.message : e).replace(HELIUS_KEY, "***").slice(0, 200));
  try { save(); } catch {}
  process.exit(0);
});
