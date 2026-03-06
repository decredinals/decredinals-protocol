#!/usr/bin/env node


require("dotenv").config();

const express = require("express");
const cors = require("cors");
const axios = require("axios");
const Database = require("better-sqlite3");
const Decred = require("decredjs-lib");
const path = require("path");

const PORT = parseInt(process.env.PORT || "3000", 10);
const DB_PATH = process.env.DB_PATH || "./dcr20_index.db";
const DCRDATA_BASE = String(process.env.DCRDATA_BASE || "https://dcrdata.decred.org").replace(/\/+$/, "");
const START_HEIGHT = parseInt(process.env.START_HEIGHT || "0", 10);
const POLL_INTERVAL_MS = parseInt(process.env.POLL_INTERVAL_MS || "1000", 10);
const BATCH_MAX = parseInt(process.env.BATCH_MAX || "25", 10);
const INSCRIPTION_VOUT = parseInt(process.env.INSCRIPTION_VOUT || "0", 10);


const MAINNET =
  (Decred.Networks && (Decred.Networks.livenet || Decred.Networks.mainnet)) ||
  null;

if (MAINNET && Decred.Networks) {
  Decred.Networks.defaultNetwork = MAINNET;
}


const EXPECT_PREFIX = "D";


const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));









const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("synchronous = NORMAL");


db.exec(`
CREATE TABLE IF NOT EXISTS meta(
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS inscriptions(
  txid TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  time INTEGER,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  body BLOB NOT NULL,
  owner_txid TEXT NOT NULL,
  owner_vout INTEGER NOT NULL,
  owner_addr TEXT
);

CREATE INDEX IF NOT EXISTS idx_insc_owner_addr ON inscriptions(owner_addr);
CREATE INDEX IF NOT EXISTS idx_insc_owner_outpoint ON inscriptions(owner_txid, owner_vout);

CREATE TABLE IF NOT EXISTS tokens(
  tick TEXT PRIMARY KEY,
  deploy_txid TEXT NOT NULL,
  deploy_height INTEGER NOT NULL,
  max TEXT,
  lim TEXT,
  decimals INTEGER DEFAULT 0,
  minted TEXT DEFAULT '0'
);

CREATE TABLE IF NOT EXISTS balances(
  address TEXT NOT NULL,
  tick TEXT NOT NULL,
  amount TEXT NOT NULL,
  PRIMARY KEY(address, tick)
);

CREATE TABLE IF NOT EXISTS pending_transfers(
  out_txid TEXT NOT NULL,
  out_vout INTEGER NOT NULL,
  tick TEXT NOT NULL,
  amt TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  to_hint TEXT,
  insc_txid TEXT NOT NULL,
  height INTEGER NOT NULL,
  time INTEGER,
  PRIMARY KEY(out_txid, out_vout)
);

CREATE INDEX IF NOT EXISTS idx_pending_from ON pending_transfers(from_addr);
CREATE INDEX IF NOT EXISTS idx_pending_tick ON pending_transfers(tick);

CREATE TABLE IF NOT EXISTS events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  txid TEXT NOT NULL,
  height INTEGER NOT NULL,
  time INTEGER,
  op TEXT NOT NULL,
  tick TEXT,
  amt TEXT,
  from_addr TEXT,
  to_addr TEXT,
  outpoint TEXT,
  note TEXT
);

CREATE INDEX IF NOT EXISTS idx_events_tick_height ON events(tick, height);
CREATE INDEX IF NOT EXISTS idx_events_from_height ON events(from_addr, height);
CREATE INDEX IF NOT EXISTS idx_events_to_height ON events(to_addr, height);

-- === MARKET (PSBT-style offers) ===
CREATE TABLE IF NOT EXISTS market_listings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  status TEXT NOT NULL,                 -- open | cancelled | filled
  seller_addr TEXT NOT NULL,
  tick TEXT NOT NULL,
  amt TEXT NOT NULL,
  price_atoms INTEGER NOT NULL,
  insc_txid TEXT NOT NULL,
  insc_vout INTEGER NOT NULL,
  insc_value INTEGER NOT NULL,
  insc_pkscript_hex TEXT NOT NULL,
  offer_b64 TEXT NOT NULL,
  buyer_addr TEXT,
  fill_txid TEXT,
  cancel_note TEXT
);

CREATE INDEX IF NOT EXISTS idx_market_listings_status ON market_listings(status);
CREATE INDEX IF NOT EXISTS idx_market_listings_tick ON market_listings(tick);
CREATE INDEX IF NOT EXISTS idx_market_listings_outpoint ON market_listings(insc_txid, insc_vout);

`);


function hasColumn(table, col) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  return cols.some((c) => String(c.name).toLowerCase() === String(col).toLowerCase());
}

if (!hasColumn("inscriptions", "insc_index")) {
  db.exec(`ALTER TABLE inscriptions ADD COLUMN insc_index INTEGER;`);
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_insc_index ON inscriptions(insc_index);`);


function metaGet(k, defVal = null) {
  const row = db.prepare("SELECT v FROM meta WHERE k=?").get(k);
  return row ? row.v : defVal;
}
function metaSet(k, v) {
  db.prepare("INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, String(v));
}

function initNextInscIndex() {
  const cur = metaGet("next_insc_index", null);
  if (cur != null) return;
  const r = db.prepare("SELECT MAX(insc_index) AS m FROM inscriptions").get();
  const next = Number.isFinite(Number(r?.m)) ? Number(r.m) + 1 : 0;
  metaSet("next_insc_index", String(next));
}
initNextInscIndex();

function allocInscIndex() {
  const v = parseInt(metaGet("next_insc_index", "0"), 10);
  const next = Number.isFinite(v) ? v : 0;
  metaSet("next_insc_index", String(next + 1));
  return next;
}


function toBigIntStr(x) {
  if (x === null || x === undefined) return null;
  const s = String(x).trim();
  if (!s) return null;
  if (!/^\d+$/.test(s)) return null;
  const cleaned = s.replace(/^0+(\d)/, "$1");
  return cleaned === "" ? "0" : cleaned;
}
function addStr(a, b) { return (BigInt(a) + BigInt(b)).toString(); }
function subStr(a, b) { return (BigInt(a) - BigInt(b)).toString(); }


const http = axios.create({
  baseURL: DCRDATA_BASE,
  timeout: 30000,
  headers: { "User-Agent": "dcr20-indexer/1.5" },
});

async function getBestHeight() {
  const { data } = await http.get("/api/block/best/height");
  return Number(data);
}
async function getBlockTxs(height) {
  const { data } = await http.get(`/api/block/${height}/tx`);
  const tx = Array.isArray(data?.tx) ? data.tx : [];
  const stx = Array.isArray(data?.stx) ? data.stx : [];
  return { tx, stx };
}
async function getTxHex(txid) {
  const { data } = await http.get(`/api/tx/hex/${txid}`);
  return String(data).trim();
}
async function getTxJSON(txid) {
  const { data } = await http.get(`/api/tx/${txid}`);
  return data;
}
async function getBlockTime(height) {
  const { data } = await http.get(`/api/block/${height}/header`);
  const t = data?.time ?? data?.timestamp ?? null;
  return t != null ? Number(t) : null;
}


function bufEqUtf8(buf, s) {
  return Buffer.isBuffer(buf) && buf.toString("utf8") === s;
}

function parseDcrinscFromTxHex(txHex) {
  const raw = Buffer.from(txHex, "hex");

  let tx;
  try { tx = new Decred.Transaction(raw); }
  catch {
    try { tx = new Decred.Transaction().fromBuffer(raw); }
    catch { return null; }
  }

  const inputs = tx.inputs || [];
  for (let vin = 0; vin < inputs.length; vin++) {
    const inp = inputs[vin];
    const scr = inp.script || inp.scriptSig || inp._script;
    if (!scr) continue;

    const chunks = scr.chunks || null;
    if (!Array.isArray(chunks) || chunks.length < 5) continue;

    const bufs = chunks
      .map((c) => c?.buf || c?.data || null)
      .filter((b) => Buffer.isBuffer(b));

    if (bufs.length < 5) continue;

    const tag = bufs[0];
    const ver = bufs[1];
    const mime = bufs[2];

    if (!bufEqUtf8(tag, "dcrinsc")) continue;
    if (!bufEqUtf8(ver, "1")) continue;

    const mimeStr = mime.toString("utf8");
    const bodyChunks = bufs.slice(3, bufs.length - 2);
    const body = Buffer.concat(bodyChunks);

    return { mime: mimeStr, body, vin };
  }
  return null;
}

function tryParseDcr20Json(bodyBuf) {
  const text = bodyBuf.toString("utf8").trim();
  if (!text) return null;

  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;

  const p = String(obj.p || "").trim().toLowerCase();
  if (p !== "dcr-20") return null;

  const op = String(obj.op || "").trim().toLowerCase();
  const tickRaw = String(obj.tick || obj.ticker || "").trim();
  const tick = tickRaw.toUpperCase();

  if (!/^[A-Z0-9]{4}$/.test(tick)) return null;
  if (!["deploy", "mint", "transfer"].includes(op)) return null;

  const max = toBigIntStr(obj.max);
  const lim = toBigIntStr(obj.lim);
  const amt = toBigIntStr(obj.amt ?? obj.amount);
  const to = obj.to ? String(obj.to).trim() : null;

  if (op === "deploy") {
    if (!max) return null;
    return { op, tick, max, lim, amt: null, to: null };
  }
  if (op === "mint") {
    if (!amt) return null;
    return { op, tick, max: null, lim: null, amt, to: null };
  }
  if (op === "transfer") {
    if (!amt) return null;
    return { op, tick, max: null, lim: null, amt, to };
  }
  return null;
}


function addrFromDcrdataVout(txJson, voutIndex) {
  try {
    const vouts = txJson?.vout || txJson?.outputs || [];
    const v = vouts[voutIndex];
    if (!v) return null;

    const addrs = v?.addresses || v?.scriptPubKey?.addresses || null;
    if (Array.isArray(addrs) && addrs[0]) return String(addrs[0]);

    if (typeof v?.address === "string") return v.address;

    return null;
  } catch {
    return null;
  }
}

function txFromHex(txHex) {
  const raw = Buffer.from(txHex, "hex");
  try { return new Decred.Transaction(raw); }
  catch { return new Decred.Transaction().fromBuffer(raw); }
}

function toScriptObj(scriptLike) {
  try {
    if (!scriptLike) return null;
    if (Decred.Script && scriptLike instanceof Decred.Script) return scriptLike;

    if (Buffer.isBuffer(scriptLike) && Decred.Script) return new Decred.Script(scriptLike);

    if (scriptLike?.buffer && Buffer.isBuffer(scriptLike.buffer) && Decred.Script) return new Decred.Script(scriptLike.buffer);
    if (scriptLike?.bytes && Buffer.isBuffer(scriptLike.bytes) && Decred.Script) return new Decred.Script(scriptLike.bytes);

    if (typeof scriptLike.toAddress === "function") return scriptLike;

    return null;
  } catch {
    return null;
  }
}

function tryDecodeOutputAddrFallback(txObj, voutIndex) {
  const outs = txObj.outputs || [];
  const o = outs[voutIndex];
  if (!o) return null;

  const scrObj = toScriptObj(o.script);
  if (!scrObj) return null;

  try {
    if (Decred.Address && typeof Decred.Address.fromScript === "function") {
      const a = Decred.Address.fromScript(scrObj, MAINNET || Decred.Networks.defaultNetwork);
      if (a) return a.toString();
    }
  } catch {}

  try {
    if (typeof scrObj.toAddress === "function") {
      const a = scrObj.toAddress(MAINNET || Decred.Networks.defaultNetwork);
      if (a) return a.toString();
    }
  } catch {}

  return null;
}

function normalizeMainnetAddr(addr) {
  if (!addr) return null;
  const s = String(addr).trim();
  if (!s) return null;
  if (s[0] === "T") return null;
  return s;
}

function inputPrevOutpointHex(inp) {
  try {
    const prev = inp.previousOutpoint || inp.prevOut || inp.outpoint;
    if (prev?.hash && prev?.index != null) {
      let h = prev.hash;
      if (Buffer.isBuffer(h)) h = Buffer.from(h).reverse().toString("hex");
      else h = String(h).trim().toLowerCase();
      const v = Number(prev.index);
      return { txid: h, vout: v };
    }
  } catch {}

  try {
    if (inp.prevTxId && Buffer.isBuffer(inp.prevTxId)) {
      const h = Buffer.from(inp.prevTxId).reverse().toString("hex");
      const v = Number(inp.outputIndex ?? inp.index ?? 0);
      return { txid: h, vout: v };
    }
  } catch {}

  return null;
}


function toAtomsFromAny(v) {
  if (v === null || v === undefined) return null;

  if (typeof v === "bigint") return v;

  if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    if (Math.floor(v) !== v) return BigInt(Math.round(v * 1e8));
    return BigInt(v);
  }

  const s = String(v).trim();
  if (!s) return null;

  if (/^\d+$/.test(s)) return BigInt(s);

  const f = Number(s);
  if (Number.isFinite(f)) return BigInt(Math.round(f * 1e8));

  return null;
}

function voutValueAtomsFromDcrdataTx(txJson, voutIndex) {
  const vouts = txJson?.vout || txJson?.outputs || [];
  const v = vouts[voutIndex];
  if (!v) return null;

  const candidates = [
    v.valueAtom, v.valueAtoms, v.atoms, v.valueSat, v.valueSats,
    v.value, v.amount, v.coin
  ];

  for (const c of candidates) {
    const a = toAtomsFromAny(c);
    if (a !== null) return a;
  }
  return null;
}

function isNullDataVout(voutObj) {
  try {
    const spk = voutObj?.scriptPubKey || voutObj?.scriptpubkey || null;
    const t = String(spk?.type || "").toLowerCase();
    if (t.includes("nulldata") || t.includes("op_return")) return true;
  } catch {}
  return false;
}

function prevOutpointsFromDcrdata(txJson) {
  const vins = txJson?.vin || txJson?.inputs || [];
  const out = [];
  for (const vin of vins) {
    const txid = (vin?.txid || vin?.txId || vin?.hash || "").toString().toLowerCase();
    const vout = vin?.vout ?? vin?.outputIndex ?? vin?.index;
    if (txid && vout !== undefined && vout !== null) {
      out.push({ txid, vout: Number(vout) });
    }
  }
  return out;
}

function addrFromAnyVout(txJson, txObj, voutIndex) {
  return (
    normalizeMainnetAddr(addrFromDcrdataVout(txJson, voutIndex)) ||
    normalizeMainnetAddr(tryDecodeOutputAddrFallback(txObj, voutIndex)) ||
    "UNKNOWN"
  );
}

async function findCarrierOutputIndex({ prevTxid, prevVout, spendTxJson, spendTxObj }) {
  let prevTxJson;
  try { prevTxJson = await getTxJSON(prevTxid); } catch { prevTxJson = null; }
  if (!prevTxJson) return 0;

  const prevAtoms = voutValueAtomsFromDcrdataTx(prevTxJson, prevVout);
  if (prevAtoms === null) return 0;

  const vouts = spendTxJson?.vout || spendTxJson?.outputs || [];
  if (Array.isArray(vouts) && vouts.length) {
    for (let i = 0; i < vouts.length; i++) {
      if (isNullDataVout(vouts[i])) continue;
      const a = voutValueAtomsFromDcrdataTx(spendTxJson, i);
      if (a !== null && a === prevAtoms) return i;
    }
  }

  try {
    const outs = spendTxObj?.outputs || [];
    for (let i = 0; i < outs.length; i++) {
      const val = outs[i]?.satoshis ?? outs[i]?.atoms ?? outs[i]?.value;
      const a = toAtomsFromAny(val);
      if (a !== null && a === prevAtoms) return i;
    }
  } catch {}

  return 0;
}


function getToken(tick) {
  return db.prepare("SELECT * FROM tokens WHERE tick=?").get(tick);
}
function setTokenMinted(tick, mintedStr) {
  db.prepare("UPDATE tokens SET minted=? WHERE tick=?").run(mintedStr, tick);
}
function upsertBalance(address, tick, amountStr) {
  db.prepare(`
    INSERT INTO balances(address,tick,amount) VALUES(?,?,?)
    ON CONFLICT(address,tick) DO UPDATE SET amount=excluded.amount
  `).run(address, tick, amountStr);
}
function getBalance(address, tick) {
  const row = db.prepare("SELECT amount FROM balances WHERE address=? AND tick=?").get(address, tick);
  return row ? row.amount : "0";
}
function addBalance(address, tick, deltaStr) {
  const cur = getBalance(address, tick);
  const next = addStr(cur, deltaStr);
  upsertBalance(address, tick, next);
  return next;
}
function subBalance(address, tick, deltaStr) {
  const cur = getBalance(address, tick);
  const next = subStr(cur, deltaStr);
  if (BigInt(next) < 0n) throw new Error("insufficient balance");
  upsertBalance(address, tick, next);
  return next;
}
function insertEvent({ txid, height, time, op, tick, amt, from_addr, to_addr, outpoint, note }) {
  db.prepare(`
    INSERT INTO events(txid,height,time,op,tick,amt,from_addr,to_addr,outpoint,note)
    VALUES(?,?,?,?,?,?,?,?,?,?)
  `).run(txid, height, time ?? null, op, tick ?? null, amt ?? null, from_addr ?? null, to_addr ?? null, outpoint ?? null, note ?? null);
}


function pendingLocked(address, tick) {
  const rows = db.prepare("SELECT amt FROM pending_transfers WHERE from_addr=? AND tick=?").all(address, tick);
  let s = 0n;
  for (const r of rows) {
    const a = toBigIntStr(r.amt) ?? "0";
    s += BigInt(a);
  }
  return s.toString();
}
function availableFor(address, tick) {
  const bal = BigInt(getBalance(address, tick));
  const locked = BigInt(pendingLocked(address, tick));
  const avail = bal - locked;
  return avail < 0n ? "0" : avail.toString();
}


const insertInscriptionStmt = db.prepare(`
  INSERT INTO inscriptions(
    txid,height,time,mime,bytes,body,owner_txid,owner_vout,owner_addr,insc_index
  )
  VALUES(?,?,?,?,?,?,?,?,?,?)
`);

const updateInscriptionOwnerStmt = db.prepare(`
  UPDATE inscriptions
  SET owner_txid=?, owner_vout=?, owner_addr=?
  WHERE txid=?
`);

const insertTokenStmt = db.prepare(`
  INSERT INTO tokens(tick,deploy_txid,deploy_height,max,lim,decimals,minted)
  VALUES(?,?,?,?,?,?,?)
`);

const pendingInsertStmt = db.prepare(`
  INSERT INTO pending_transfers(out_txid,out_vout,tick,amt,from_addr,to_hint,insc_txid,height,time)
  VALUES(?,?,?,?,?,?,?,?,?)
`);

const pendingGetStmt = db.prepare(`
  SELECT * FROM pending_transfers WHERE out_txid=? AND out_vout=?
`);

const pendingDeleteStmt = db.prepare(`
  DELETE FROM pending_transfers WHERE out_txid=? AND out_vout=?
`);

function alreadyIndexedTx(txid) {
  return !!db.prepare("SELECT 1 FROM inscriptions WHERE txid=?").get(txid);
}


function applyDcr20Deploy({ txid, height, time, dcr20, ownerAddr }) {
  const { tick, max, lim } = dcr20;
  if (getToken(tick)) {
    insertEvent({ txid, height, time, op: "ignored", tick, note: "deploy ignored (already deployed)" });
    return;
  }
  insertTokenStmt.run(tick, txid, height, max, lim, 0, "0");
  insertEvent({ txid, height, time, op: "deploy", tick, note: `max=${max}${lim ? " lim=" + lim : ""}`, from_addr: ownerAddr });
}

function applyDcr20Mint({ txid, height, time, dcr20, ownerAddr }) {
  const { tick, amt } = dcr20;
  const tok = getToken(tick);
  if (!tok) {
    insertEvent({ txid, height, time, op: "ignored", tick, amt, from_addr: ownerAddr, note: "mint ignored (token not deployed)" });
    return;
  }
  const limTok = tok.lim ? BigInt(tok.lim) : null;
  if (limTok && BigInt(amt) > limTok) {
    insertEvent({ txid, height, time, op: "rejected", tick, amt, from_addr: ownerAddr, note: "mint rejected (over lim)" });
    return;
  }
  const minted = BigInt(tok.minted || "0");
  const maxTok = BigInt(tok.max);
  if (minted + BigInt(amt) > maxTok) {
    insertEvent({ txid, height, time, op: "rejected", tick, amt, from_addr: ownerAddr, note: "mint rejected (over max)" });
    return;
  }

  const nextMinted = (minted + BigInt(amt)).toString();
  setTokenMinted(tick, nextMinted);
  addBalance(ownerAddr, tick, amt);
  insertEvent({ txid, height, time, op: "mint", tick, amt, from_addr: ownerAddr, to_addr: ownerAddr, note: `minted_total=${nextMinted}` });
}


function applyDcr20TransferIntent({ txid, height, time, dcr20, ownerAddr, outVout }) {
  const { tick, amt, to } = dcr20;
  const tok = getToken(tick);
  if (!tok) {
    insertEvent({ txid, height, time, op: "ignored", tick, amt, from_addr: ownerAddr, note: "transfer ignored (token not deployed)" });
    return;
  }

  
  try {
    const a = BigInt(amt);
    const bal = BigInt(getBalance(ownerAddr, tick));
    const locked = BigInt(pendingLocked(ownerAddr, tick));
    const avail = bal - locked;

    if (avail < a) {
      insertEvent({
        txid, height, time,
        op: "rejected",
        tick, amt,
        from_addr: ownerAddr,
        note: `transfer rejected (insufficient available: balance=${bal} locked=${locked})`
      });
      return;
    }
  } catch (e) {
    insertEvent({ txid, height, time, op: "rejected", tick, amt, from_addr: ownerAddr, note: "transfer rejected (" + (e?.message || e) + ")" });
    return;
  }

  const outpoint = `${txid}:${outVout}`;

  
  try {
    pendingInsertStmt.run(txid, outVout, tick, amt, ownerAddr, to || null, txid, height, time ?? null);
    insertEvent({
      txid,
      height,
      time,
      op: "transfer",
      tick,
      amt,
      from_addr: ownerAddr,
      to_addr: to || null,
      outpoint,
      note: "locked (pending; will finalize on spend)"
    });
  } catch (e) {
    insertEvent({ txid, height, time, op: "rejected", tick, amt, from_addr: ownerAddr, outpoint, note: "transfer rejected (duplicate outpoint)" });
  }
}


function applySpendIfPending({ spendTxid, height, time, prevTxid, prevVout, receiverAddr }) {
  const row = pendingGetStmt.get(prevTxid, prevVout);
  if (!row) return false;

  
  try {
    subBalance(row.from_addr, row.tick, row.amt);
  } catch (e) {
    
    insertEvent({
      txid: spendTxid,
      height,
      time,
      op: "rejected",
      tick: row.tick,
      amt: row.amt,
      from_addr: row.from_addr,
      to_addr: receiverAddr,
      outpoint: `${prevTxid}:${prevVout}`,
      note: "spend rejected (insufficient on finalize: " + (e?.message || e) + ")"
    });
    return false;
  }

  addBalance(receiverAddr, row.tick, row.amt);
  pendingDeleteStmt.run(prevTxid, prevVout);

  insertEvent({
    txid: spendTxid,
    height,
    time,
    op: "spend",
    tick: row.tick,
    amt: row.amt,
    from_addr: row.from_addr,
    to_addr: receiverAddr,
    outpoint: `${prevTxid}:${prevVout}`,
    note: row.to_hint ? `to_hint=${row.to_hint}` : "ok"
  });

  return true;
}


async function indexHeight(height) {
  const { tx, stx } = await getBlockTxs(height);
  const time = await getBlockTime(height);

  const allTxids = []
    .concat(tx.map((x) => x?.txid || x?.hash || x).filter(Boolean))
    .concat(stx.map((x) => x?.txid || x?.hash || x).filter(Boolean));

  for (const txid of allTxids) {
    let txHex;
    try { txHex = await getTxHex(txid); }
    catch { continue; }

    let txJson = null;
    try { txJson = await getTxJSON(txid); } catch {}

    const txObj = txFromHex(txHex);

    
    const receiverAddrVout0 = addrFromAnyVout(txJson, txObj, 0);

    
    const prevsFromJson = prevOutpointsFromDcrdata(txJson);
    const inputs = txObj.inputs || [];
    const prevsFromObj = inputs.map(inputPrevOutpointHex).filter(Boolean);
    const prevs = prevsFromJson.length ? prevsFromJson : prevsFromObj;

    for (const prev of prevs) {
      
      const affected = db.prepare(`
        SELECT txid FROM inscriptions WHERE owner_txid=? AND owner_vout=?
      `).all(prev.txid, prev.vout);

      if (affected && affected.length) {
        const carrierVout = await findCarrierOutputIndex({
          prevTxid: prev.txid,
          prevVout: prev.vout,
          spendTxJson: txJson,
          spendTxObj: txObj
        });

        const newOwnerAddr = addrFromAnyVout(txJson, txObj, carrierVout);

        for (const a of affected) {
          updateInscriptionOwnerStmt.run(txid, carrierVout, newOwnerAddr, a.txid);
          insertEvent({
            txid,
            height,
            time,
            op: "owner_update",
            to_addr: newOwnerAddr,
            outpoint: `${prev.txid}:${prev.vout}`,
            note: `inscription=${a.txid} new_owner_outpoint=${txid}:${carrierVout}`
          });
        }
      }

      
      applySpendIfPending({
        spendTxid: txid,
        height,
        time,
        prevTxid: prev.txid,
        prevVout: prev.vout,
        receiverAddr: receiverAddrVout0
      });
    }

    
    if (alreadyIndexedTx(txid)) continue;

    const ins = parseDcrinscFromTxHex(txHex);
    if (!ins) continue;

    
    const ownerAddr = addrFromAnyVout(txJson, txObj, INSCRIPTION_VOUT);

    
    const inscIndex = db.transaction(() => {
      const idx = allocInscIndex();
      insertInscriptionStmt.run(
        txid,
        height,
        time ?? null,
        ins.mime,
        ins.body.length,
        ins.body,
        txid,
        INSCRIPTION_VOUT,
        ownerAddr,
        idx
      );
      return idx;
    })();

    insertEvent({
      txid,
      height,
      time,
      op: "inscribe",
      outpoint: `${txid}:${INSCRIPTION_VOUT}`,
      note: `insc_index=${inscIndex}`
    });

    const dcr20 = tryParseDcr20Json(ins.body);
    if (!dcr20) continue;

    if (dcr20.op === "deploy") {
      applyDcr20Deploy({ txid, height, time, dcr20, ownerAddr });
    } else if (dcr20.op === "mint") {
      applyDcr20Mint({ txid, height, time, dcr20, ownerAddr });
    } else if (dcr20.op === "transfer") {
      applyDcr20TransferIntent({ txid, height, time, dcr20, ownerAddr, outVout: INSCRIPTION_VOUT });
    }
  }

  metaSet("last_height", height);
}

let isIndexing = false;

async function loop() {
  if (isIndexing) return;
  isIndexing = true;

  try {
    const best = await getBestHeight();
    let last = parseInt(metaGet("last_height", String(START_HEIGHT - 1)), 10);
    if (!Number.isFinite(last)) last = START_HEIGHT - 1;

    let next = last + 1;
    if (next < START_HEIGHT) next = START_HEIGHT;

    let n = 0;
    while (next <= best && n < BATCH_MAX) {
      await indexHeight(next);
      next++;
      n++;
    }
  } catch (e) {
    console.error("[index] error:", e?.message || e);
  } finally {
    isIndexing = false;
  }
}

setInterval(loop, POLL_INTERVAL_MS);
loop();


function enrichInscriptionRow(row) {
  const v = Number(INSCRIPTION_VOUT || 0);

  const txid = String(row.txid || "");
  const ownerTxid = String(row.owner_txid || "");
  const ownerVout = Number(row.owner_vout ?? 0);

  const inscription_id = `${txid}:${v}`;         
  const inscription_id_pretty = `${txid}i${v}`;  
  const location = inscription_id;               
  const owner_outpoint = `${ownerTxid}:${ownerVout}`;

  return {
    ...row,
    insc_vout: v,
    inscription_id,
    inscription_id_pretty,
    location,
    owner_outpoint,
    insc_index: row.insc_index ?? null
  };
}
function cashinalsLikeFieldsForPendingRow(p) {
  const v = Number(p.out_vout ?? INSCRIPTION_VOUT ?? 0);
  const txid = String(p.out_txid);
  const inscription_id = `${txid}:${v}`;
  const inscription_id_pretty = `${txid}i${v}`;
  const location = inscription_id;

  
  
  const owner_outpoint = `${txid}:${v}`;

  return {
    insc_vout: v,
    inscription_id,
    inscription_id_pretty,
    location,
    owner_outpoint,
    content_url: `/api/content/${txid}`,
  };
}


const getInscriptionBodyStmt = db.prepare(`SELECT body FROM inscriptions WHERE txid=?`);
function dcr20MetaFromTxid(txid) {
  try {
    const r = getInscriptionBodyStmt.get(txid);
    if (!r?.body) return null;
    return tryParseDcr20Json(r.body) || null;
  } catch {
    return null;
  }
}


app.get("/api/status", async (_req, res) => {
  try {
    const best = await getBestHeight();
    const last = parseInt(metaGet("last_height", String(START_HEIGHT - 1)), 10);
    const nextInsc = parseInt(metaGet("next_insc_index", "0"), 10);

    res.json({
      ok: true,
      network: "mainnet",
      expectPrefix: EXPECT_PREFIX,
      dcrdata: DCRDATA_BASE,
      bestHeight: best,
      indexedHeight: last,
      db: DB_PATH,
      pollIntervalMs: POLL_INTERVAL_MS,
      startHeight: START_HEIGHT,
      inscriptionVout: INSCRIPTION_VOUT,
      nextInscIndex: Number.isFinite(nextInsc) ? nextInsc : 0
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.get("/inscriptions/transferable/:address", (req, res) => {
  const address = String(req.params.address || "").trim();
  const limit = Math.min(parseInt(req.query.limit || "200", 10), 1000);

  const rows = db.prepare(`
    SELECT out_txid, out_vout, tick, amt, from_addr, to_hint, insc_txid, height, time
    FROM pending_transfers
    WHERE from_addr=?
    ORDER BY height DESC
    LIMIT ?
  `).all(address, limit);

  const items = rows.map((p) => ({
    type: "dcr-20-transferable",
    tick: p.tick,
    amt: String(p.amt),
    from: p.from_addr,
    to_hint: p.to_hint || null,

    txid: p.out_txid,
    vout: Number(p.out_vout),

    outpoint: `${p.out_txid}:${p.out_vout}`,

    ...cashinalsLikeFieldsForPendingRow(p),
  }));

  res.json({ ok: true, address, items });
});

app.get("/api/tokens", (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || "100", 10), 500);
  const offset = Math.max(parseInt(req.query.offset || "0", 10), 0);
  const rows = db.prepare(`
    SELECT tick, deploy_txid, deploy_height, max, lim, decimals, minted
    FROM tokens
    ORDER BY deploy_height DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset);
  res.json({ ok: true, limit, offset, items: rows });
});

app.get("/api/token/:tick", (req, res) => {
  const tick = String(req.params.tick || "").toUpperCase();
  const tok = db.prepare("SELECT * FROM tokens WHERE tick=?").get(tick);
  if (!tok) return res.status(404).json({ ok: false, error: "not found" });

  const holders = db.prepare("SELECT COUNT(*) AS n FROM balances WHERE tick=? AND amount!='0'").get(tick)?.n || 0;
  const pending = db.prepare("SELECT COUNT(*) AS n FROM pending_transfers WHERE tick=?").get(tick)?.n || 0;

  res.json({ ok: true, token: tok, holders, pendingTransfers: pending });
});


app.get("/api/balances/:address", (req, res) => {
  const address = String(req.params.address || "").trim();
  const rows = db.prepare("SELECT tick, amount FROM balances WHERE address=? ORDER BY tick ASC").all(address);

  const items = rows.map((r) => {
    const tick = String(r.tick);
    const balance = toBigIntStr(r.amount) ?? "0";
    const transferable = pendingLocked(address, tick);
    const available = (BigInt(balance) - BigInt(transferable));
    return {
      tick,
      amount: balance,                 
      balance,                         
      transferable,
      available: (available < 0n ? "0" : available.toString())
    };
  });

  res.json({ ok: true, address, items });
});

app.get("/api/holders/:tick", (req, res) => {
  const tick = String(req.params.tick || "").toUpperCase();
  const limit = Math.min(parseInt(req.query.limit || "200", 10), 1000);
  const offset = Math.max(parseInt(req.query.offset || "0", 10), 0);

  const rows = db.prepare(`
    SELECT address, amount
    FROM balances
    WHERE tick=? AND amount!='0'
    ORDER BY CAST(amount AS INTEGER) DESC
    LIMIT ? OFFSET ?
  `).all(tick, limit, offset);

  res.json({ ok: true, tick, limit, offset, items: rows });
});

app.get("/api/events", (req, res) => {
  const tick = req.query.tick ? String(req.query.tick).toUpperCase() : null;
  const address = req.query.address ? String(req.query.address).trim() : null;

  const limit = Math.min(parseInt(req.query.limit || "200", 10), 1000);
  const offset = Math.max(parseInt(req.query.offset || "0", 10), 0);

  let sql = `SELECT id, txid, height, time, op, tick, amt, from_addr, to_addr, outpoint, note FROM events`;
  const where = [];
  const args = [];

  if (tick) { where.push("tick=?"); args.push(tick); }
  if (address) { where.push("(from_addr=? OR to_addr=?)"); args.push(address, address); }

  if (where.length) sql += " WHERE " + where.join(" AND ");
  sql += " ORDER BY height DESC, id DESC LIMIT ? OFFSET ?";
  args.push(limit, offset);

  const rows = db.prepare(sql).all(...args);
  res.json({ ok: true, tick, address, limit, offset, items: rows });
});

app.get("/api/inscriptions", (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || "100", 10), 500);
  const offset = Math.max(parseInt(req.query.offset || "0", 10), 0);

  const rowsRaw = db.prepare(`
    SELECT txid, insc_index, height, time, mime, bytes, owner_txid, owner_vout, owner_addr
    FROM inscriptions
    ORDER BY insc_index DESC
    LIMIT ? OFFSET ?
  `).all(limit, offset);

  const rows = rowsRaw.map(enrichInscriptionRow);
  res.json({ ok: true, limit, offset, items: rows });
});

app.get("/api/content/:txid", (req, res) => {
  const txid = String(req.params.txid || "").trim();
  const row = db.prepare("SELECT mime, body FROM inscriptions WHERE txid=?").get(txid);
  if (!row) return res.status(404).send("not found");
  res.setHeader("Content-Type", row.mime || "application/octet-stream");
  res.send(row.body);
});

app.get("/api/pending/:address", (req, res) => {
  const address = String(req.params.address || "").trim();
  const limit = Math.min(parseInt(req.query.limit || "200", 10), 1000);
  const rows = db.prepare(`
    SELECT out_txid, out_vout, tick, amt, from_addr, to_hint, insc_txid, height, time
    FROM pending_transfers
    WHERE from_addr=?
    ORDER BY height DESC
    LIMIT ?
  `).all(address, limit);
  res.json({ ok: true, address, items: rows });
});

app.get("/inscriptions/by-owner/:address", (req, res) => {
  const address = String(req.params.address || "").trim();
  const rowsRaw = db.prepare(`
    SELECT txid, insc_index, height, time, mime, bytes, owner_txid, owner_vout, owner_addr
    FROM inscriptions
    WHERE owner_addr=?
    ORDER BY insc_index DESC
  `).all(address);

  const rows = rowsRaw.map(enrichInscriptionRow);
  res.json(rows);
});

app.listen(PORT, () => {
  console.log(`DCR-20 indexer listening on http://localhost:${PORT}`);
  console.log(`DB_PATH=${DB_PATH}`);
  console.log(`DCRDATA_BASE=${DCRDATA_BASE}`);
  console.log(`START_HEIGHT=${START_HEIGHT}  INSCRIPTION_VOUT=${INSCRIPTION_VOUT}`);
  console.log(`NETWORK=mainnet (forced)`);
});



app.get("/api/market/listings", (req, res) => {
  try{
    const status = String(req.query.status || "open");
    const tick = req.query.tick ? String(req.query.tick).toLowerCase() : null;
    const limit = Math.min(parseInt(req.query.limit || "50", 10), 200);
    const offset = Math.max(parseInt(req.query.offset || "0", 10), 0);

    let rows;
    if (tick){
      rows = db.prepare(
        `SELECT * FROM market_listings
         WHERE status=? AND tick=?
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      ).all(status, tick, limit, offset);
    } else {
      rows = db.prepare(
        `SELECT * FROM market_listings
         WHERE status=?
         ORDER BY id DESC
         LIMIT ? OFFSET ?`
      ).all(status, limit, offset);
    }
    res.json({ ok:true, rows });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.get("/api/market/listing/:id", (req, res) => {
  try{
    const id = parseInt(req.params.id, 10);
    const row = db.prepare(`SELECT * FROM market_listings WHERE id=?`).get(id);
    if (!row) return res.status(404).json({ ok:false, error:"not found" });
    res.json({ ok:true, row });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});


app.post("/api/market/list", (req, res) => {
  try{
    const {
      seller_addr,
      tick,
      amt,
      price_atoms,
      insc_txid,
      insc_vout,
      insc_value,
      insc_pkscript_hex,
      offer_b64
    } = (req.body || {});

    if (!seller_addr || !tick || !amt || !price_atoms || !insc_txid || (insc_vout===undefined) || !insc_value || !insc_pkscript_hex || !offer_b64){
      return res.status(400).json({ ok:false, error:"missing fields" });
    }

    const now = Date.now();
    const info = db.prepare(
      `INSERT INTO market_listings
        (created_at, updated_at, status, seller_addr, tick, amt, price_atoms, insc_txid, insc_vout, insc_value, insc_pkscript_hex, offer_b64)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(now, now, "open", String(seller_addr), String(tick).toLowerCase(), String(amt), Number(price_atoms), String(insc_txid), Number(insc_vout), Number(insc_value), String(insc_pkscript_hex), String(offer_b64));

    res.json({ ok:true, id: info.lastInsertRowid });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.post("/api/market/cancel", (req, res) => {
  try{
    const { id, seller_addr, note } = (req.body || {});
    if (!id || !seller_addr) return res.status(400).json({ ok:false, error:"missing id/seller_addr" });

    const row = db.prepare(`SELECT * FROM market_listings WHERE id=?`).get(Number(id));
    if (!row) return res.status(404).json({ ok:false, error:"not found" });
    if (row.status !== "open") return res.status(400).json({ ok:false, error:"not open" });
    if (String(row.seller_addr) !== String(seller_addr)) return res.status(403).json({ ok:false, error:"seller mismatch" });

    const now = Date.now();
    db.prepare(`UPDATE market_listings SET status='cancelled', updated_at=?, cancel_note=? WHERE id=?`)
      .run(now, note ? String(note) : null, Number(id));

    res.json({ ok:true });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});

app.post("/api/market/fill", (req, res) => {
  try{
    const { id, buyer_addr, fill_txid } = (req.body || {});
    if (!id || !buyer_addr || !fill_txid) return res.status(400).json({ ok:false, error:"missing fields" });

    const row = db.prepare(`SELECT * FROM market_listings WHERE id=?`).get(Number(id));
    if (!row) return res.status(404).json({ ok:false, error:"not found" });
    if (row.status !== "open") return res.status(400).json({ ok:false, error:"not open" });

    const now = Date.now();
    db.prepare(`UPDATE market_listings SET status='filled', updated_at=?, buyer_addr=?, fill_txid=? WHERE id=?`)
      .run(now, String(buyer_addr), String(fill_txid), Number(id));

    res.json({ ok:true });
  }catch(e){
    res.status(500).json({ ok:false, error:String(e && e.message || e) });
  }
});
