import fs from "node:fs";

const CFG = {
  RUN_MINUTES: Number(process.env.RUN_MINUTES) > 0 ? Number(process.env.RUN_MINUTES) : 55,
  MAX_PER_DAY: 70,
  MIN_CREATOR_USD: 2, // FILTER 1: creator must hold at least this much (checked at launch and at the end)
  MAX_HOLDERS: 1, // FILTER 2: max real holders allowed (the creator counts as one)
  HOLD_MINUTES: 50, // a token is only sent if it still passes after this long (50 minutes)
  MIN_CREATOR_KEEP_PCT: 95, // creator must still hold at least this % of their launch buy (0 = off)
  EARLY_CHECK_MIN: 3, // one cheap check at this age drops dumped / crowded tokens early
  EARLY_DROP_EXTRA_ACCOUNTS: 2, // early check only drops tokens with clearly too many holders
  FINAL_GRACE_MINUTES: 40, // how long past HOLD_MINUTES to keep retrying a check that could not finish
  HARD_EXPIRE_HOURS: 6, // a token that still could not be checked after this long is dropped
  CHECK_EVERY_SEC: 25, // how often the watch loop wakes up
  EARLY_RETRY_SEC: 60,
  FINAL_RETRY_SEC: 120,
  MAX_CHECKS_PER_CYCLE: 8,
  MAX_RPC_CALLS_PER_DAY: 25000, // hard daily ceiling on Helius calls (protects your free credits)
  MAX_WATCH: 2000,
  KEEP_SEEN: 5000,
  WARN_EVERY_HOURS: 6,
  SOL_USD_FALLBACK: 120, // only used if the live SOL price can't be fetched
  SUMMARY_EVERY_RUN: true, // true = Telegram summary after every run, false = only after manual runs
  FAIL_MESSAGES: "digest", // tokens that did NOT pass: "digest" = grouped message, "each" = one message per token, "off" = none
  DIGEST_EVERY_MIN: 10, // how often the grouped "did not pass" message is sent
};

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
const PUMP_SUPPLY = 1_000_000_000; // pump.fun tokens all have 1B supply

const isAddr = (s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s || "");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;")
  .replace(/</g, "&lt;").replace(/>/g, "&gt;");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fmtNum = (n) => n >= 1e6 ? (n / 1e6).toFixed(2) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : n.toFixed(0);
const ageStr = (ms) => {
  const m = Math.floor(ms / 60000);
  return m >= 60 ? Math.floor(m / 60) + "h " + (m % 60) + "m" : m + "m";
};

// ---------- state ----------
const STATE_FILE = "state.json";
let st = {};
try { st = JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) || {}; } catch {}
if (typeof st !== "object" || Array.isArray(st)) st = {};
const todayStr = () => new Date().toISOString().slice(0, 10);
if (st.day !== todayStr()) { st.day = todayStr(); st.count = 0; }
st.count = Number(st.count) || 0;
st.lastWarn = Number(st.lastWarn) || 0;
st.rpcDay = typeof st.rpcDay === "string" ? st.rpcDay : todayStr();
st.rpcCalls = Number(st.rpcCalls) || 0;
const seen = new Set(Array.isArray(st.seen) ? st.seen : []);
const watch = new Map(Array.isArray(st.watch) ? st.watch : []);
delete st.handles; // no longer used (X filters removed)

// true once today's alert limit has been sent (then nothing more is checked until midnight UTC)
function capReached() {
  if (st.day !== todayStr()) { st.day = todayStr(); st.count = 0; }
  return st.count >= CFG.MAX_PER_DAY;
}
// how many Helius calls are left in today's budget
function rpcBudgetLeft() {
  if (st.rpcDay !== todayStr()) { st.rpcDay = todayStr(); st.rpcCalls = 0; }
  return CFG.MAX_RPC_CALLS_PER_DAY - st.rpcCalls;
}

// ---------- stats + rejection breakdown ----------
const stats = { events: 0, creatorOk: 0, noX: 0, watched: 0, alerts: 0 };
const rej = {};
const bump = (k) => { rej[k] = (rej[k] || 0) + 1; };

function buildReport() {
  const lines = [
    "SCAN REPORT",
    `new tokens seen: ${stats.events}`,
    `passed creator>=$${CFG.MIN_CREATOR_USD} at launch: ${stats.creatorOk}`,
    `no X account linked: ${stats.noX}`,
    `put on watchlist: ${stats.watched}`,
    `alerts sent: ${stats.alerts}`,
    `alerts today: ${st.count} / ${CFG.MAX_PER_DAY}`,
    `Helius calls today: ${st.rpcCalls} / ${CFG.MAX_RPC_CALLS_PER_DAY}`,
    "",
    "Why tokens were rejected:",
  ];
  for (const k of Object.keys(rej).sort((a, b) => rej[b] - rej[a])) {
    lines.push(`  ${k}: ${rej[k]}`);
  }
  lines.push("", `still watching (waiting for the ${CFG.HOLD_MINUTES}-minute check): ${watch.size}`);
  return lines.join("\n");
}

function save() {
  st.seen = [...seen].slice(-CFG.KEEP_SEEN);
  st.watch = [...watch.entries()];
  fs.writeFileSync(STATE_FILE, JSON.stringify(st));
}

// ---------- helpers ----------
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
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const body = { chat_id: TG_CHAT, text, disable_web_page_preview: true };
      if (html) body.parse_mode = "HTML";
      const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (res.ok) return true;
      console.log("Telegram error", res.status);
      // a bad request (not rate limiting) will fail every time, so don't retry
      if (res.status >= 400 && res.status < 500 && res.status !== 429) return false;
    } catch { console.log("Telegram network error (try " + attempt + " of 3)"); }
    if (attempt < 3) await sleep(3000);
  }
  return false;
}

async function warn(msg) {
  if (Date.now() - st.lastWarn < CFG.WARN_EVERY_HOURS * 3600000) return;
  if (await tg("⚠️ PumpPortal bot warning: " + esc(msg))) st.lastWarn = Date.now();
}

// ---------- "did not pass" messages ----------
const REASON_TEXT = {
  creator_sold_all: "creator sold everything",
  creator_sold_all_early: "creator sold everything",
  creator_sold_part: "creator sold part of their tokens",
  creator_value_below_min: "creator holds less than the minimum",
  too_many_holders: "too many holders",
  too_many_holders_early: "too many holders",
  watch_dropped_after_errors: "could not be checked (errors)",
  expired: "could not be checked in time",
};
const reasonText = (r) => REASON_TEXT[r] || String(r).replace(/_/g, " ");

const failed = []; // tokens that did not pass, waiting to be reported
let lastDigest = Date.now();

function failLine(f) {
  const name = f.name || f.symbol
    ? `${esc(f.name)}${f.symbol ? " ($" + esc(f.symbol) + ")" : ""}`
    : "(no name)";
  return `❌ ${name}\n${esc(reasonText(f.reason))} (${esc(f.stage)}, ${ageStr(f.age)} old)\n<code>${esc(f.mint)}</code>`;
}

async function reportFail(mint, w, reason, stage) {
  if (CFG.FAIL_MESSAGES === "off") return;
  const item = {
    mint, reason, stage, age: Date.now() - (w.t || Date.now()),
    name: w.name || "", symbol: w.symbol || "",
  };
  if (CFG.FAIL_MESSAGES === "each") {
    await tg("<b>Did not pass the filter check</b>\n\n" + failLine(item));
    return;
  }
  failed.push(item);
}

async function sendFailDigest(force) {
  if (!failed.length) return;
  if (!force && Date.now() - lastDigest < CFG.DIGEST_EVERY_MIN * 60000) return;
  lastDigest = Date.now();
  const items = failed.splice(0, failed.length);
  let chunk = `<b>Did not pass the filter check: ${items.length}</b>`;
  for (const f of items) {
    const line = failLine(f);
    if (chunk.length + line.length + 2 > 3500) { // Telegram messages are limited in length
      await tg(chunk);
      chunk = "<b>(continued)</b>";
    }
    chunk += "\n\n" + line;
  }
  await tg(chunk);
}

// ---------- SOL price ----------
let solUsd = CFG.SOL_USD_FALLBACK;
async function refreshSol() {
  const r = await getJson("https://api.coinbase.com/v2/prices/SOL-USD/spot");
  const v = parseFloat(r.data?.data?.amount);
  if (r.ok && v > 0) solUsd = v;
  else console.log("SOL price fetch failed, using", solUsd);
}

// ---------- Helius + price ----------
async function rpc(method, params) {
  if (rpcBudgetLeft() <= 0) {
    const e = new Error("helius daily budget used up");
    e.budget = true;
    throw e;
  }
  st.rpcCalls++;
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

async function largestAccounts(mint) {
  const big = await rpc("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]);
  return (Array.isArray(big?.value) ? big.value : []).filter((a) => Number(a.amount) > 0);
}

// EARLY check (1 Helius call): drop tokens that are already dumped or crowded.
// Returns {drop: reason} | {retry: reason} | {ok: true}
async function earlyCheck(mint) {
  const accts = await largestAccounts(mint);
  if (accts.length === 0) return { retry: "no_token_accounts_yet" };
  // the bonding curve holds one account; if only one account is left, the creator sold everything
  if (accts.length === 1) return { drop: "creator_sold_all_early" };
  if (accts.length > CFG.MAX_HOLDERS + 1 + CFG.EARLY_DROP_EXTRA_ACCOUNTS) return { drop: "too_many_holders_early" };
  return { ok: true };
}

// FINAL check (after HOLD_MINUTES): everything must still be true.
// Returns {status: "wait" | "drop" | "alert", reason, ...}
async function finalCheck(mint, w) {
  const accts = await largestAccounts(mint);
  if (accts.length === 0) return { status: "wait", reason: "no_token_accounts" };
  if (accts.length > CFG.MAX_HOLDERS + 1) return { status: "drop", reason: "too_many_holders" };

  const sig = accts.map((a) => a.address + ":" + a.amount).sort().join("|");
  let bal;
  if (w.sig === sig && w.bal && typeof w.bal === "object") {
    bal = w.bal; // nothing changed since the last full check: no extra Helius calls
  } else {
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

    // keep only real wallets (system-program owned): this drops the bonding curve, burn address, etc.
    const oi = await rpc("getMultipleAccounts", [
      owners, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }]);
    const ov = Array.isArray(oi?.value) ? oi.value : [];
    const isWallet = {};
    owners.forEach((o, i) => {
      const v = ov[i];
      isWallet[o] = !!v && v.owner === SYSTEM_PROGRAM && !EXCLUDE_OWNERS.has(o);
    });
    bal = {};
    accts.forEach((a, i) => {
      const o = ownerOf[i];
      if (!o || !isWallet[o]) return;
      const amt = parseFloat(a.uiAmountString ?? a.uiAmount ?? "0") || 0;
      bal[o] = (bal[o] || 0) + amt;
    });
    w.sig = sig;
    w.bal = bal;
  }

  const n = Object.keys(bal).length;
  if (n < 1) return { status: "drop", reason: "creator_sold_all" };
  if (n > CFG.MAX_HOLDERS) return { status: "drop", reason: "too_many_holders" };
  if (!(w.creator in bal)) return { status: "drop", reason: "creator_sold_all" };

  const keptPct = w.initialBuy > 0 ? bal[w.creator] / w.initialBuy * 100 : null;
  if (CFG.MIN_CREATOR_KEEP_PCT > 0 && keptPct !== null && keptPct < CFG.MIN_CREATOR_KEEP_PCT)
    return { status: "drop", reason: "creator_sold_part" };

  // price: live market price first, fall back to the creator's launch buy price
  let price = await getPrice(mint);
  if (price === null && w.initialBuy > 0 && w.launchUsd > 0) price = w.launchUsd / w.initialBuy;
  if (price === null) return { status: "wait", reason: "no_price_found" };

  const creatorUsd = bal[w.creator] * price;
  if (creatorUsd < CFG.MIN_CREATOR_USD) return { status: "drop", reason: "creator_value_below_min" };

  const holders = Object.entries(bal)
    .map(([wallet, amount]) => ({ wallet, amount, usd: amount * price, isCreator: wallet === w.creator }))
    .sort((a, b) => b.amount - a.amount);
  return { status: "alert", holders, creatorUsd, keptPct };
}

// ---------- new token pipeline ----------
// true if the token metadata links to an X / Twitter account anywhere
const X_RE = /(^|[\/.@\s])(x\.com|twitter\.com)\b/i;
function hasX(meta) {
  const tw = String(meta?.twitter ?? "").trim();
  if (tw) return true;
  for (const k of ["website", "external_url", "telegram", "description"]) {
    const v = meta?.[k];
    if (typeof v === "string" && X_RE.test(v)) return true;
  }
  const ext = meta?.extensions;
  if (ext && typeof ext === "object" && String(ext.twitter ?? "").trim()) return true;
  return false;
}

// backup servers that host the same IPFS file if the main one refuses us
const IPFS_GATEWAYS = [
  "https://ipfs.io/ipfs/",
  "https://gateway.pinata.cloud/ipfs/",
  "https://dweb.link/ipfs/",
  "https://w3s.link/ipfs/",
];

function metaUrls(uri) {
  const m = String(uri).match(/\/ipfs\/([^/?#]+)/);
  if (!m) return [uri];
  return [...new Set([uri, ...IPFS_GATEWAYS.map((g) => g + m[1])])];
}

// returns { meta } on success, or { meta: null, why } with the reason it failed
async function fetchMeta(uri) {
  const urls = metaUrls(uri);
  let why = "network_or_timeout";
  for (let round = 0; round < 2; round++) {
    for (const url of urls) {
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { "user-agent": UA } });
        if (r.ok) {
          try {
            const j = await r.json();
            if (j && typeof j === "object") return { meta: j };
            why = "bad_json";
          } catch { why = "bad_json"; }
        } else {
          why = "http_" + r.status;
        }
      } catch { why = "network_or_timeout"; }
    }
    if (round < 1) await sleep(3000);
  }
  return { meta: null, why };
}

// creator buy is big enough: now make sure there is NO X account, then put it on the watchlist
async function admit(msg, usd) {
  const { meta, why } = await fetchMeta(msg.uri);
  if (!meta) return bump("meta_fetch_failed_" + why);
  if (hasX(meta)) return bump("has_x_account_linked");
  stats.noX++;
  watch.set(msg.mint, {
    creator: msg.traderPublicKey,
    name: typeof msg.name === "string" ? msg.name.slice(0, 40) : "",
    symbol: typeof msg.symbol === "string" ? msg.symbol.slice(0, 15) : "",
    launchUsd: usd,
    initialBuy: Number(msg.initialBuy) > 0 ? Number(msg.initialBuy) : 0,
    t: Date.now(), lastCheck: 0, errs: 0, early: false,
  });
  stats.watched++;
  while (watch.size > CFG.MAX_WATCH) {
    watch.delete(watch.keys().next().value);
    bump("watch_overflow");
  }
}

function onEvent(msg) {
  if (!msg || msg.txType !== "create" || typeof msg.mint !== "string") return;
  stats.events++;
  lastEvent = Date.now();
  // save credits: do nothing once the daily alert limit or the Helius budget is used up
  if (capReached()) return bump("skipped_daily_alert_limit_reached");
  if (rpcBudgetLeft() <= 0) return bump("skipped_helius_budget_used_up");
  if (seen.has(msg.mint)) return bump("pre_already_seen");
  if (!isAddr(msg.mint) || !isAddr(msg.traderPublicKey)) return bump("pre_bad_address");
  if (typeof msg.solAmount !== "number") return bump("pre_no_creator_buy_amount");
  const usd = msg.solAmount * solUsd;
  if (usd < CFG.MIN_CREATOR_USD) return bump("pre_creator_buy_below_min");
  if (typeof msg.uri !== "string" || !msg.uri.startsWith("http")) return bump("pre_no_metadata_uri");
  stats.creatorOk++;
  seen.add(msg.mint);
  admit(msg, usd).catch(() => bump("admit_error"));
}

let stopping = false;
let heliusPausedUntil = 0;

// handles a Helius error; returns true if the loop should stop for this cycle
async function onRpcError(e, w) {
  if (e && e.budget) {
    await warn("Helius daily call budget (" + CFG.MAX_RPC_CALLS_PER_DAY + ") used up. Checks resume after midnight UTC.");
    return true;
  }
  const msg = String(e && e.message ? e.message : "error").replace(HELIUS_KEY, "***").slice(0, 200);
  console.log("Holder check error:", msg);
  if (/could not find|not a valid mint|invalid param|not found/i.test(msg)) {
    w.lastWait = "mint_not_found_yet";
    return false;
  }
  if (/40[13]|429/.test(msg)) {
    heliusPausedUntil = Date.now() + 10 * 60000;
    await warn("Holder check problem: " + msg + ". Check your Helius key and credits.");
    return true;
  }
  w.errs = (w.errs || 0) + 1;
  return false;
}

async function sendAlert(mint, w, res, now) {
  const title = w.name || w.symbol
    ? `${esc(w.name)}${w.symbol ? " ($" + esc(w.symbol) + ")" : ""}`
    : "(no name)";
  const lines = [
    `✅ <b>PASSED the ${CFG.HOLD_MINUTES}-minute check</b>`,
    title,
    "",
    `CA: <code>${esc(mint)}</code>`,
    "",
    `<b>Held for ${ageStr(now - w.t)} - creator has NOT sold</b>`,
    `<b>Holders: ${res.holders.length}</b> | Creator holds: $${res.creatorUsd.toFixed(0)}` +
      (res.keptPct !== null ? ` (${res.keptPct.toFixed(0)}% of launch buy)` : ""),
    `Creator launch buy: ~$${w.launchUsd.toFixed(0)}`,
    "",
    "<b>Breakdown:</b>",
  ];
  res.holders.forEach((h, i) => {
    const pct = (h.amount / PUMP_SUPPLY * 100).toFixed(2);
    lines.push(
      `${i + 1}. ${h.isCreator ? "Creator" : "Holder"} <code>${esc(h.wallet)}</code>`,
      `   ${fmtNum(h.amount)} tokens (${pct}%) ≈ $${h.usd.toFixed(0)}`,
    );
  });
  lines.push(
    "",
    `X search: https://x.com/search?q=${esc(mint)}`,
    `Chart: https://dexscreener.com/solana/${esc(mint)}`,
    `Pump: https://pump.fun/coin/${esc(mint)}`,
  );
  return tg(lines.join("\n"));
}

async function watchLoop() {
  while (!stopping) {
    await sleep(CFG.CHECK_EVERY_SEC * 1000);
    if (stopping) break;

    await sendFailDigest(false);

    // Remove tokens that are too old. A token is NEVER dropped for being late unless its final
    // check was tried at least once (so a gap between runs can no longer make tokens vanish unchecked).
    const now0 = Date.now();
    for (const [mint, w] of [...watch.entries()]) {
      const age = now0 - w.t;
      const graceOver = age > (CFG.HOLD_MINUTES + CFG.FINAL_GRACE_MINUTES) * 60000;
      const hardOver = age > CFG.HARD_EXPIRE_HOURS * 3600000;
      if (hardOver || (graceOver && w.finalTried)) {
        bump("expired_final_check_" + (w.lastWait || "never_ran"));
        watch.delete(mint);
        await reportFail(mint, w, "expired", "timeout");
      }
    }
    if (Date.now() < heliusPausedUntil) continue;
    if (capReached()) continue; // today's alert limit is done: no checks, no Helius calls
    if (rpcBudgetLeft() <= 0) continue;

    // which tokens are due for a check right now
    const now = Date.now();
    const due = [];
    for (const [mint, w] of watch.entries()) {
      const age = now - w.t;
      const since = now - (w.lastCheck || 0);
      if (age >= CFG.HOLD_MINUTES * 60000) {
        if (since >= CFG.FINAL_RETRY_SEC * 1000) due.push([mint, w, "final"]);
      } else if (!w.early && age >= CFG.EARLY_CHECK_MIN * 60000) {
        if (since >= CFG.EARLY_RETRY_SEC * 1000) due.push([mint, w, "early"]);
      }
    }
    due.sort((a, b) => ((a[2] === "final" ? 0 : 1) - (b[2] === "final" ? 0 : 1)) || (a[1].lastCheck - b[1].lastCheck));

    for (const [mint, w, kind] of due.slice(0, CFG.MAX_CHECKS_PER_CYCLE)) {
      if (stopping) break;
      if (capReached()) break;
      w.lastCheck = Date.now();

      if (kind === "early") {
        let r;
        try { r = await earlyCheck(mint); }
        catch (e) {
          if (await onRpcError(e, w)) break;
          if (w.errs >= 5) {
            bump("watch_dropped_after_errors"); watch.delete(mint);
            await reportFail(mint, w, "watch_dropped_after_errors", "3-minute check");
          }
          continue;
        }
        if (r.drop) {
          bump("early_drop_" + r.drop); watch.delete(mint);
          await reportFail(mint, w, r.drop, "early check");
        }
        else if (r.retry) { w.lastWait = r.retry; }
        else { w.early = true; }
        continue;
      }

      w.finalTried = true;
      let res;
      try { res = await finalCheck(mint, w); }
      catch (e) {
        if (await onRpcError(e, w)) break;
        if (w.errs >= 5) {
          bump("watch_dropped_after_errors"); watch.delete(mint);
          await reportFail(mint, w, "watch_dropped_after_errors", HOLD_LABEL());
        }
        continue;
      }
      if (res.status === "drop") {
        bump("final_drop_" + res.reason); watch.delete(mint);
        await reportFail(mint, w, res.reason, HOLD_LABEL());
        continue;
      }
      if (res.status !== "alert") { w.lastWait = res.reason; continue; }

      watch.delete(mint); st.count++;
      save();
      const ok = await sendAlert(mint, w, res, Date.now());
      if (!ok) { st.count--; break; }
      stats.alerts++;
    }
  }
}

const HOLD_LABEL = () => CFG.HOLD_MINUTES + "-minute check";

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
  console.log("SOL/USD", solUsd, "| running for", CFG.RUN_MINUTES, "min | watching", watch.size,
    "| Helius calls today", st.rpcCalls);
  if (PING) await tg("✅ PumpPortal bot connected. Test run started.");

  const endAt = Date.now() + CFG.RUN_MINUTES * 60000;
  connect();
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

  await sendFailDigest(true); // send any "did not pass" messages that are still waiting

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
