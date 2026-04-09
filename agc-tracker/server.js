require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = 3456;

const ALCHEMY_RPC = process.env.RPC_URL;
if (!ALCHEMY_RPC) { console.error('Missing RPC_URL in .env'); process.exit(1); }
const PUBLIC_RPC = 'https://mainnet.base.org';

const LIKWID_POOL = '0x065d449ec9d139740343990b7e1cf05fa830e4ba';
const AGC_TOKEN   = '0x26dbb1b6f7455414d796ee3abda8c8a94c15f27a';
const POOL_ID     = '0x373c2bdfaab6de142f04af74588308261908ae94d09e9b33c2c4647cba6389f7';
const SWAP_TOPIC  = '0x9cabf96bbc00f3f126d1b309884416fe322227e57a50b1da86a5e142c78bb696';
const TOTAL_SUPPLY = 21_000_000_000;
const BLOCK_TIME  = 2;

// --- State ---
const trades = [];
let ethPriceUsd = 2180;
let lastPollBlock = 0;
let loadingProgress = { active: false, pct: 0 };
const sseClients = new Set();
const blockTsCache = new Map();
let poolLiquidity = { eth: 0, agc: 0 };
let circulatingSupply = 0;

// --- RPC ---
let rpcId = 0;
async function rpcCall(url, method, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
  const res = await fetch(url, { signal: ctrl.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  return data.result;
  } finally { clearTimeout(timer); }
}
const alchemy = (m, p) => rpcCall(ALCHEMY_RPC, m, p);
const base = (m, p) => rpcCall(PUBLIC_RPC, m, p);

async function baseBatch(calls) {
  if (!calls.length) return [];
  const BATCH_LIMIT = 10;
  const allResults = new Array(calls.length).fill(null);
  for (let i = 0; i < calls.length; i += BATCH_LIMIT) {
    const chunk = calls.slice(i, i + BATCH_LIMIT);
    const body = chunk.map((c, j) => ({ jsonrpc: '2.0', id: j, method: c.method, params: c.params }));
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(PUBLIC_RPC, { signal: ctrl.signal,
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      const arr = (Array.isArray(data) ? data : [data]).sort((a, b) => a.id - b.id);
      for (let j = 0; j < arr.length; j++) allResults[i + j] = arr[j]?.result || null;
    } catch {} finally { clearTimeout(timer); }
  }
  return allResults;
}

function hex(n) { return '0x' + n.toString(16); }

// --- Decode ---
function decodeSwapLog(log) {
  const data = log.data.slice(2);
  if (data.length < 128) return null;
  const v = h => { const x = BigInt('0x' + h); return x >= (1n << 255n) ? x - (1n << 256n) : x; };
  const ethWei = v(data.slice(0, 64));
  const agcWei = v(data.slice(64, 128));
  if (agcWei === 0n || ethWei === 0n) return null;
  const ethAmount = Number(ethWei) / 1e18;
  const agcAmount = Number(agcWei) / 1e18;
  const priceEth = Math.abs(ethAmount / agcAmount);
  return {
    txHash: log.transactionHash,
    blockNumber: parseInt(log.blockNumber, 16),
    ethAmount, agcAmount,
    isBuy: agcWei > 0n,
    priceEth,
    priceUsd: priceEth * ethPriceUsd,
    volumeEth: Math.abs(ethAmount),
    volumeUsd: Math.abs(ethAmount) * ethPriceUsd
  };
}

// --- Block timestamps (estimate from block number, exact for recent) ---
let refBlock = 0, refTimestamp = 0;

async function calibrateBlockTime() {
  try {
    const block = await base('eth_getBlockByNumber', ['latest', false]);
    refBlock = parseInt(block.number, 16);
    refTimestamp = parseInt(block.timestamp, 16);
  } catch {}
}

function estimateTimestamp(blockNum) {
  if (blockTsCache.has(blockNum)) return blockTsCache.get(blockNum);
  if (refBlock && refTimestamp) return refTimestamp - (refBlock - blockNum) * BLOCK_TIME;
  return Math.floor(Date.now() / 1000) - (lastPollBlock - blockNum) * BLOCK_TIME;
}

async function resolveTimestamps(blockNums) {
  return blockNums.map(b => estimateTimestamp(b));
}

// --- Historical loading via public RPC (10K block chunks) ---
async function loadHistory(hours) {
  const currentBlock = parseInt(await base('eth_blockNumber', []), 16);
  lastPollBlock = currentBlock;
  const totalBlocks = Math.floor(hours * 3600 / BLOCK_TIME);
  const startBlock = currentBlock - totalBlocks;
  const CHUNK = 2000;
  const totalChunks = Math.ceil(totalBlocks / CHUNK);

  loadingProgress = { active: true, pct: 0 };
  console.log(`Loading ${hours}h history (${totalBlocks} blocks in ${totalChunks} chunks)...`);

  let found = 0;
  for (let i = totalChunks - 1; i >= 0; i--) {
    const from = startBlock + i * CHUNK;
    const to = Math.min(from + CHUNK - 1, currentBlock);
    try {
      const logs = await base('eth_getLogs', [{
        fromBlock: hex(from), toBlock: hex(to),
        address: LIKWID_POOL, topics: [SWAP_TOPIC, POOL_ID]
      }]);
      if (logs?.length) {
        const swaps = logs.map(decodeSwapLog).filter(Boolean);
        const timestamps = await resolveTimestamps(swaps.map(s => s.blockNumber));
        for (let j = 0; j < swaps.length; j++) {
          swaps[j].timestamp = timestamps[j];
          trades.push(swaps[j]);
        }
        found += swaps.length;
      }
    } catch (err) {
      console.error(`  chunk ${i}: ${err.message.slice(0, 60)}`);
    }
    loadingProgress.pct = Math.round((totalChunks - i) / totalChunks * 100);
    console.log(`  ${i + 1}/${totalChunks} (${loadingProgress.pct}%) - ${found} swaps`);
  }

  trades.sort((a, b) => a.timestamp - b.timestamp);
  loadingProgress = { active: false, pct: 100 };
  console.log(`Done: ${trades.length} trades`);
}

// --- Live polling (Alchemy, 10-block range) ---
async function pollNewTrades() {
  try {
    const cur = parseInt(await alchemy('eth_blockNumber', []), 16);
    if (lastPollBlock >= cur) return;
    let b = lastPollBlock + 1;
    const newTrades = [];
    while (b <= cur) {
      const to = Math.min(b + 9, cur);
      try {
        const logs = await alchemy('eth_getLogs', [{
          fromBlock: hex(b), toBlock: hex(to),
          address: LIKWID_POOL, topics: [SWAP_TOPIC, POOL_ID]
        }]);
        for (const log of (logs || [])) {
          const swap = decodeSwapLog(log);
          if (swap) {
            swap.timestamp = Math.floor(Date.now() / 1000);
            trades.push(swap);
            newTrades.push(swap);
          }
        }
      } catch {}
      b = to + 1;
    }
    if (newTrades.length) {
      // Resolve real timestamps
      const ts = await resolveTimestamps(newTrades.map(t => t.blockNumber));
      for (let i = 0; i < newTrades.length; i++) newTrades[i].timestamp = ts[i];
      const msg = JSON.stringify({ type: 'trades', data: newTrades });
      for (const c of sseClients) c.write(`data: ${msg}\n\n`);
      console.log(`+${newTrades.length} live`);
    }
    lastPollBlock = cur;
  } catch (err) { console.error('Poll:', err.message); }
}

// --- Candles ---
function buildCandles(secs) {
  if (!trades.length) return [];
  const out = [];
  let cur = null;
  for (const t of trades) {
    const time = Math.floor(t.timestamp / secs) * secs;
    if (!cur || cur.time !== time) {
      if (cur) out.push(cur);
      cur = { time, open: t.priceUsd, high: t.priceUsd, low: t.priceUsd, close: t.priceUsd, volume: 0 };
    }
    cur.high = Math.max(cur.high, t.priceUsd);
    cur.low = Math.min(cur.low, t.priceUsd);
    cur.close = t.priceUsd;
    cur.volume += t.volumeUsd;
  }
  if (cur) out.push(cur);
  return out;
}

// --- ETH price ---
async function updateEthPrice() {
  try {
    const res = await fetch('https://api.coingecko.com/api/v3/simple/price?ids=ethereum&vs_currencies=usd');
    const data = await res.json();
    if (data.ethereum?.usd) {
      ethPriceUsd = data.ethereum.usd;
      for (const t of trades) { t.priceUsd = t.priceEth * ethPriceUsd; t.volumeUsd = t.volumeEth * ethPriceUsd; }
    }
    console.log(`ETH: $${ethPriceUsd}`);
  } catch {}
}

// --- Pool & supply info ---
async function updatePoolInfo() {
  try {
    // AGC balance in pool
    const agcBal = await alchemy('eth_call', [{ to: AGC_TOKEN, data: '0x70a08231' + LIKWID_POOL.slice(2).padStart(64, '0') }, 'latest']);
    poolLiquidity.agc = Number(BigInt(agcBal)) / 1e18;

    // ETH balance of pool
    const ethBal = await alchemy('eth_getBalance', [LIKWID_POOL, 'latest']);
    poolLiquidity.eth = Number(BigInt(ethBal)) / 1e18;

    // Circulating supply (totalSupply from contract)
    const supply = await alchemy('eth_call', [{ to: AGC_TOKEN, data: '0x18160ddd' }, 'latest']);
    circulatingSupply = Number(BigInt(supply)) / 1e18;
  } catch (err) { console.error('Pool info:', err.message); }
}

// --- Holders (via BaseScan scrape + on-chain balances) ---
let holdersCache = { data: [], ts: 0 };

async function scrapeHolderAddresses() {
  const allAddrs = new Set();
  for (let page = 1; page <= 3; page++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const res = await fetch(
        'https://basescan.org/token/generic-tokenholders2?a=' + AGC_TOKEN + '&s=0&p=' + page + '&pSize=50',
        { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } }
      );
      const html = await res.text();
      const matches = html.match(/0x[a-fA-F0-9]{40}/g) || [];
      for (const a of matches) allAddrs.add(a.toLowerCase());
    } catch {} finally { clearTimeout(timer); }
  }
  allAddrs.delete(AGC_TOKEN);
  allAddrs.delete(LIKWID_POOL);
  return [...allAddrs];
}

async function getTopHolders() {
  // Cache for 2 minutes
  if (Date.now() - holdersCache.ts < 120000 && holdersCache.data.length > 0) return holdersCache.data;
  try {
    const addrs = await scrapeHolderAddresses();
    if (!addrs.length) return holdersCache.data;

    // Fetch balances individually via public RPC (reliable)
    const holders = [];
    const BATCH = 10;
    for (let i = 0; i < addrs.length; i += BATCH) {
      const chunk = addrs.slice(i, i + BATCH);
      const body = chunk.map((a, j) => ({
        jsonrpc: '2.0', id: j, method: 'eth_call',
        params: [{ to: AGC_TOKEN, data: '0x70a08231' + a.slice(2).padStart(64, '0') }, 'latest']
      }));
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 8000);
        const res = await fetch(PUBLIC_RPC, { signal: ctrl.signal, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const data = await res.json();
        clearTimeout(timer);
        const arr = Array.isArray(data) ? data.sort((a, b) => a.id - b.id) : [];
        for (let j = 0; j < arr.length; j++) {
          const r = arr[j]?.result;
          if (!r || r === '0x' || r === '0x' + '0'.repeat(64)) continue;
          try {
            const bal = Number(BigInt(r)) / 1e18;
            if (bal > 100) holders.push({ address: chunk[j], balance: bal, pct: 0 });
          } catch {}
        }
      } catch {}
    }
    holders.sort((a, b) => b.balance - a.balance);
    const top = holders.slice(0, 30);
    if (circulatingSupply > 0) {
      for (const h of top) h.pct = (h.balance / circulatingSupply * 100);
    }
    holdersCache = { data: top, ts: Date.now() };
    return top;
  } catch (err) { console.error('Holders:', err.message); return holdersCache.data; }
}


// --- Wallet trades ---
app.get('/api/wallet-trades/:address', async (req, res) => {
  const addr = req.params.address.toLowerCase();
  try {
    // Get AGC transfers for this wallet
    const [buys, sells] = await Promise.all([
      alchemy('alchemy_getAssetTransfers', [{
        fromAddress: LIKWID_POOL, toAddress: addr,
        contractAddresses: [AGC_TOKEN], category: ['erc20'],
        order: 'desc', maxCount: '0x32', withMetadata: true
      }]),
      alchemy('alchemy_getAssetTransfers', [{
        fromAddress: addr, toAddress: LIKWID_POOL,
        contractAddresses: [AGC_TOKEN], category: ['erc20'],
        order: 'desc', maxCount: '0x32', withMetadata: true
      }])
    ]);
    const txSet = new Set();
    const walletTrades = [];
    for (const t of [...buys.transfers, ...sells.transfers]) {
      if (txSet.has(t.hash)) continue;
      txSet.add(t.hash);
      const isBuy = t.from.toLowerCase() === LIKWID_POOL;
      const agcAmount = parseFloat(t.value);
      const ts = Math.floor(new Date(t.metadata.blockTimestamp).getTime() / 1000);
      // Find matching trade for price
      const match = trades.find(tr => tr.txHash === t.hash);
      walletTrades.push({
        txHash: t.hash, timestamp: ts, isBuy,
        agcAmount: isBuy ? agcAmount : -agcAmount,
        priceUsd: match?.priceUsd || 0,
        volumeEth: match?.volumeEth || 0,
        maker: addr
      });
    }
    walletTrades.sort((a, b) => a.timestamp - b.timestamp);
    res.json(walletTrades);
  } catch (err) { res.json([]); }
});

// --- Express ---
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/trades', (req, res) => {
  res.json(trades.slice(-(parseInt(req.query.limit) || 100)).reverse());
});

app.get('/api/candles', (req, res) => {
  const map = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400 };
  res.json(buildCandles(map[req.query.interval] || 300));
});

app.get('/api/stats', (req, res) => {
  const now = Date.now() / 1000;
  const t24h = trades.filter(t => t.timestamp > now - 86400);
  const cur = trades[trades.length - 1];
  const first = t24h[0] || cur;
  const price = cur?.priceUsd || 0;
  const priceEth = cur?.priceEth || 0;
  const mcap = price > 0 ? circulatingSupply * price : 0;
  const fdv = price > 0 ? TOTAL_SUPPLY * price : 0;
  const tvl = poolLiquidity.eth * ethPriceUsd + poolLiquidity.agc * price;
  res.json({
    price, priceEth,
    change24h: first?.priceUsd ? ((price - first.priceUsd) / first.priceUsd * 100) : 0,
    volume24h: t24h.reduce((s, t) => s + t.volumeUsd, 0),
    ethPrice: ethPriceUsd,
    trades24h: t24h.length, totalTrades: trades.length,
    mcap, fdv, tvl,
    circulatingSupply, totalSupply: TOTAL_SUPPLY,
    poolEth: poolLiquidity.eth, poolAgc: poolLiquidity.agc,
    loading: loadingProgress
  });
});

app.get('/api/holders', async (req, res) => res.json(await getTopHolders()));

app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('data: {"type":"connected"}\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// --- Start ---
async function main() {
  console.log('AGC Tracker starting...');
  await updateEthPrice();
  await updatePoolInfo();
  await calibrateBlockTime();
  app.listen(PORT, () => console.log(`\n  AGC Tracker: http://localhost:${PORT}\n`));

  await loadHistory(24);

  setInterval(pollNewTrades, 20000);
  setInterval(updateEthPrice, 300000);
  setInterval(updatePoolInfo, 60000);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
