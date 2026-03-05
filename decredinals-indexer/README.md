

Node.js Decredinals indexer for **Decred inscriptions**, backed by SQLite and exposed via an HTTP API.

Repo:
- `indexer.js` — indexer + HTTP API server (single process)
- `dcr20_index.db` — created at runtime (SQLite, WAL)
- `package.json` — deps + scripts

---

## What it indexes

### 1) Inscriptions (arbitrary content: images, JSON, text, etc.)
The indexer scans Decred blocks, fetches **raw tx hex**, parses scripts and looks for an inscription reveal payload tagged with:

- tag: `dcrinsc`
- version: `1`
- mime: UTF‑8 string (e.g. `application/json`, `image/webp`, `image/png`, `text/plain`, …)
- body: arbitrary bytes (concatenated from pushed chunks)

Stored per inscription:
- `txid`
- `height`, `time`
- `mime`
- `bytes` (length)
- `body` (BLOB, raw bytes)
- ownership pointer: `owner_txid`, `owner_vout`, `owner_addr`

### 2) DCR-20 ops embedded inside inscription bodies
If an inscription body can be decoded as UTF‑8 JSON and contains:
- `p: "dcr-20"`
- `op: "deploy" | "mint" | "transfer"`
- `tick`: token tick (4 chars)


---

## External blockchain data source (APIs used)

This indexer uses **dcrdata**.

Config:
- `DCRDATA_BASE` (default: `https://dcrdata.decred.org`)

Endpoints used:
- `GET /api/block/best/height` — chain tip height
- `GET /api/block/{height}/tx` — txids in a block (regular + stake tx arrays)
- `GET /api/block/{height}/header` — block time
- `GET /api/tx/hex/{txid}` — raw tx hex for script parsing
- `GET /api/tx/{txid}` — decoded tx JSON (used mainly to resolve output addresses)

HTTP:
- `axios` with 30s timeout and custom `User-Agent`

---

## How scanning works

### Height progression
- On start, reads the last processed height from SQLite `meta` (cursor).
- If DB is empty, starts from `START_HEIGHT`.
- Polls chain tip every `POLL_INTERVAL_MS`.
- Processes blocks sequentially, up to `BATCH_MAX` per loop.

### For each block
For each height:
1) fetch list of txids for the block
2) for each txid:
   - fetch tx hex
   - parse tx inputs/scripts to try to extract a `dcrinsc` payload
   - if found:
     - compute `time` via block header
     - store `mime`, `body` bytes in `inscriptions`
     - derive initial/current ownership pointer (`owner_txid`, `owner_vout`, `owner_addr`)
     - if body is JSON DCR‑20 → process op and update token state

---

## Ownership model (how it knows “who owns” an inscription)

The indexer tracks ownership using an **outpoint pointer**:
- `owner_txid`
- `owner_vout`

This pointer represents the UTXO believed to currently carry the inscription. The human‑readable address `owner_addr` is resolved from the carrier output’s script (via dcrdata tx JSON first, with a script→address fallback).

> Note: `INSCRIPTION_VOUT` (default `0`) is used as a default vout choice in places where the indexer needs to pick a carrier output index.

---

## DCR‑20 semantics implemented

### Tables
- `tokens` — deploy params + minted total
- `balances` — balances per (address, tick)
- `pending_transfers` — transfer inscriptions awaiting spend finalization
- `events` — append-only journal

### Deploy
On `deploy`:
- creates a token row (`max`, `lim`, `minted=0`)
- records an event

### Mint
On `mint`:
- credits the **current owner address** of the inscription
- updates `tokens.minted`
- records an event

### Transfer (two-phase)
Transfer inscriptions are handled in two-step way:
1) creation of `transfer` inscription → creates a row in `pending_transfers`
2) when that outpoint is spent → applies actual balance move and clears the pending entry

---

## SQLite schema (high level)

Core tables:
- `meta(k,v)` — cursor/state
- `inscriptions(txid, height, time, mime, bytes, body, owner_txid, owner_vout, owner_addr)`
- `tokens(tick, deploy_txid, deploy_height, max, lim, decimals, minted)`
- `balances(address, tick, amount)`
- `pending_transfers(out_txid, out_vout, tick, amt, from_addr, to_hint, insc_txid, height, time)`
- `events(id, txid, height, time, op, tick, amt, from_addr, to_addr, outpoint, note)`

Market tables:
- `market_listings(...)` with `status: open|cancelled|filled` and stored offer template

DB mode:
- `journal_mode = WAL`
- `synchronous = NORMAL`

---

## HTTP API

### Status
- `GET /api/status`

### Inscriptions & content (this is where “pictures” are)
- `GET /api/inscriptions` — lists inscriptions (metadata)
- `GET /inscriptions/by-owner/:address` — list inscriptions owned by address
- `GET /api/content/:txid` — **raw content bytes** with `Content-Type` set to the stored `mime`

Because `/api/content/:txid` returns the exact bytes and MIME, browsers will render:
- `image/webp`, `image/png`, `image/jpeg` as images
- `application/json` as raw JSON
- any other types as their respective content

### Tokens / balances / events
- `GET /api/tokens`
- `GET /api/token/:tick`
- `GET /api/balances/:address`
- `GET /api/holders/:tick`
- `GET /api/pending/:address`
- `GET /api/events`
- `GET /inscriptions/transferable/:address`

### Market
- `GET /api/market/listings`
- `GET /api/market/listing/:id`
- `POST /api/market/list`
- `POST /api/market/cancel`
- `POST /api/market/fill`

---

## Configuration (env vars)

- `PORT` — HTTP port
- `DB_PATH` — SQLite file path
- `DCRDATA_BASE` — dcrdata base URL
- `START_HEIGHT` — initial sync height if DB has no cursor
- `POLL_INTERVAL_MS` — polling cadence
- `BATCH_MAX` — max blocks per loop
- `INSCRIPTION_VOUT` — default vout used when choosing a carrier output index

---

## Install & run

```bash
npm install
npm start
```

Example `.env`:
```bash
PORT=3000
DB_PATH=./dcr20_index.db
DCRDATA_BASE=https://dcrdata.decred.org
START_HEIGHT=0
POLL_INTERVAL_MS=1000
BATCH_MAX=25
INSCRIPTION_VOUT=0
```

---

## Dependencies

Runtime deps (from `package.json`):
- express, cors
- axios
- better-sqlite3
- decredjs-lib
- dotenv
- unorm
