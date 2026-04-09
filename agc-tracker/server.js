require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3456;

// --- Config ---
const ALCHEMY_RPC = process.env.RPC_URL;
if (!ALCHEMY_RPC) { console.error('Missing RPC_URL in .env'); process.exit(1); }
const PUBLIC_RPC = 'https://mainnet.base.org';

const LIKWID_POOL = '0x065d449ec9d139740343990b7e1cf05fa830e4ba';
const AGC_TOKEN   = '0x26dbb1b6f7455414d796ee3abda8c8a94c15f27a';
const POOL_ID     = '0x373c2bdfaab6de142f04af74588308261908ae94d09e9b33c2c4647cba6389f7';
const SWAP_TOPIC  = '0x9cabf96bbc00f3f126d1b309884416fe322227e57a50b1da86a5e142c78bb696';
const TOTAL_SUPPLY = 21_000_000_000; // MAX_SUPPLY() from contract
const BLOCK_TIME   = 2;             // Base ~2s blocks
const HISTORY_HOURS = 24;
const CHUNK_BLOCKS  = 2000;
const POLL_INTERVAL = 15000;

// --- State ---
const trades = [];
let ethPriceUsd = 2180;
let lastPollBlock = 0;
let loadingProgress = { active: false, pct: 0 };
let poolLiquidity = { eth: 0, agc: 0 };
let circulatingSupply = 0;
let refBlock = 0, refTimestamp = 0;
let holdersCache = { data: [], ts: 0 };
const sseClients = new Set();

// --- RPC helpers ---
let rpcId = 0;

async function rpcCall(url, method, params) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal, method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params })
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error.message);
    return data.result;
  } finally { clearTimeout(timer); }
}

const alchemy = (m, p) => rpcCall(ALCHEMY_RPC, m, p);
const base    = (m, p) => rpcCall(PUBLIC_RPC, m, p);
const hex     = n => '0x' + n.toString(16);

// --- Swap event decoder ---
function decodeSwapLog(log) {
  const data = log.data.slice(2);
  if (data.length < 128) return null;

  const int256 = h => {
    const x = BigInt('0x' + h);
    return x >= (1n << 255n) ? x - (1n << 256n) : x;
  };

  const ethWei = int256(data.slice(0, 64));
  const agcWei = int256(data.slice(64, 128));
  if (agcWei === 0n || ethWei === 0n) return null;

  const ethAmount = Number(ethWei) / 1e18;
  const agcAmount = Number(agcWei) / 1e18;
  const priceEth  = Math.abs(ethAmount / agcAmount);

  return {
    txHash: log.transactionHash,
    blockNumber: parseInt(log.blockNumber, 16),
    ethAmount, agcAmount,
    isBuy: agcWei > 0n,
    priceEth,
    priceUsd:  priceEth * ethPriceUsd,
    volumeEth: Math.abs(ethAmount),
    volumeUsd: Math.abs(ethAmount) * ethPriceUsd
  };
}

// --- Timestamp estimation ---
async function calibrateBlockTime() {
  try {
    const block = await base('eth_getBlockByNumber', ['latest', false]);
    refBlock     = parseInt(block.number, 16);
    refTimestamp  = parseInt(block.timestamp, 16);
  } catch {}
}

function estimateTimestamp(blockNum) {
  if (refBlock && refTimestamp) return refTimestamp - (refBlock - blockNum) * BLOCK_TIME;
  return Math.floor(Date.now() / 1000) - (lastPollBlock - blockNum) * BLOCK_TIME;
}

// --- Data loading ---
async function loadHistory(hours) {
  const currentBlock = parseInt(await base('eth_blockNumber', []), 16);
  lastPollBlock = currentBlock;

  const totalBlocks = Math.floor(hours * 3600 / BLOCK_TIME);
  const startBlock  = currentBlock - totalBlocks;
  const totalChunks = Math.ceil(totalBlocks / CHUNK_BLOCKS);

  loadingProgress = { active: true, pct: 0 };
  console.log(`Loading ${hours}h history (${totalChunks} chunks)...`);

  let found = 0;
  for (let i = totalChunks - 1; i >= 0; i--) {
    const from = startBlock + i * CHUNK_BLOCKS;
    const to   = Math.min(from + CHUNK_BLOCKS - 1, currentBlock);
    try {
      const logs = await base('eth_getLogs', [{
        fromBlock: hex(from), toBlock: hex(to),
        address: LIKWID_POOL, topics: [SWAP_TOPIC, POOL_ID]
      }]);
      if (logs?.length) {
        for (const log of logs) {
          const swap = decodeSwapLog(log);
          if (swap) {
            swap.timestamp = estimateTimestamp(swap.blockNumber);
            trades.push(swap);
            found++;
          }
        }
      }
    } catch (err) {
      console.error(`  chunk ${i}: ${err.message.slice(0, 60)}`);
    }
    loadingProgress.pct = Math.round((totalChunks - i) / totalChunks * 100);
    if ((totalChunks - i) % 5 === 0 || i === 0) {
      console.log(`  ${loadingProgress.pct}% — ${found} swaps`);
    }
  }

  trades.sort((a, b) => a.timestamp - b.timestamp);
  loadingProgress = { active: false, pct: 100 };
  console.log(`Done: ${trades.length} trades`);
}

// --- Live polling ---
async function pollNewTrades() {
  try {
    const cur = parseInt(await base('eth_blockNumber', []), 16);
    if (lastPollBlock >= cur) return;

    const logs = await base('eth_getLogs', [{
      fromBlock: hex(lastPollBlock + 1), toBlock: hex(cur),
      address: LIKWID_POOL, topics: [SWAP_TOPIC, POOL_ID]
    }]);

    const newTrades = [];
    for (const log of (logs || [])) {
      const swap = decodeSwapLog(log);
      if (swap) {
        swap.timestamp = estimateTimestamp(swap.blockNumber);
        trades.push(swap);
        newTrades.push(swap);
      }
    }

    if (newTrades.length) {
      await calibrateBlockTime();
      for (const t of newTrades) t.timestamp = estimateTimestamp(t.blockNumber);
      const msg = JSON.stringify({ type: 'trades', data: newTrades });
      for (const c of sseClients) c.write(`data: ${msg}\n\n`);
      console.log(`+${newTrades.length} live`);
    }

    lastPollBlock = cur;
  } catch (err) { console.error('Poll:', err.message); }
}

// --- Candle builder ---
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
    cur.low  = Math.min(cur.low, t.priceUsd);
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
      for (const t of trades) {
        t.priceUsd  = t.priceEth * ethPriceUsd;
        t.volumeUsd = t.volumeEth * ethPriceUsd;
      }
    }
    console.log(`ETH: $${ethPriceUsd}`);
  } catch {}
}

// --- Pool & supply ---
async function updatePoolInfo() {
  try {
    const [agcBal, ethBal, supply] = await Promise.all([
      alchemy('eth_call', [{ to: AGC_TOKEN, data: '0x70a08231' + LIKWID_POOL.slice(2).padStart(64, '0') }, 'latest']),
      alchemy('eth_getBalance', [LIKWID_POOL, 'latest']),
      alchemy('eth_call', [{ to: AGC_TOKEN, data: '0x18160ddd' }, 'latest'])
    ]);
    poolLiquidity.agc = Number(BigInt(agcBal)) / 1e18;
    poolLiquidity.eth = Number(BigInt(ethBal)) / 1e18;
    circulatingSupply = Number(BigInt(supply)) / 1e18;
  } catch (err) { console.error('Pool info:', err.message); }
}

// --- Holders ---
async function scrapeHolderAddresses() {
  const allAddrs = new Set();
  for (let page = 1; page <= 3; page++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    try {
      const url = `https://basescan.org/token/generic-tokenholders2?a=${AGC_TOKEN}&s=0&p=${page}&pSize=50`;
      const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0' } });
      const html = await res.text();
      for (const a of (html.match(/0x[a-fA-F0-9]{40}/g) || [])) allAddrs.add(a.toLowerCase());
    } catch {} finally { clearTimeout(timer); }
  }
  allAddrs.delete(AGC_TOKEN);
  allAddrs.delete(LIKWID_POOL);
  return [...allAddrs];
}

async function getTopHolders() {
  if (Date.now() - holdersCache.ts < 120000 && holdersCache.data.length) return holdersCache.data;

  try {
    const addrs = await scrapeHolderAddresses();
    if (!addrs.length) return holdersCache.data;

    const getBalance = async (addr) => {
      try {
        const r = await alchemy('eth_call', [
          { to: AGC_TOKEN, data: '0x70a08231' + addr.slice(2).padStart(64, '0') }, 'latest'
        ]);
        return (r && r.length > 10) ? Number(BigInt(r)) / 1e18 : 0;
      } catch { return 0; }
    };

    const holders = [];
    for (let i = 0; i < addrs.length; i += 5) {
      const bals = await Promise.all(addrs.slice(i, i + 5).map(getBalance));
      bals.forEach((bal, j) => {
        if (bal > 100) holders.push({ address: addrs[i + j], balance: bal, pct: 0 });
      });
    }

    holders.sort((a, b) => b.balance - a.balance);
    const top = holders.slice(0, 30);
    if (circulatingSupply > 0) top.forEach(h => h.pct = h.balance / circulatingSupply * 100);

    holdersCache = { data: top, ts: Date.now() };
    return top;
  } catch (err) {
    console.error('Holders:', err.message);
    return holdersCache.data;
  }
}

// --- Express routes ---
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/stats', (req, res) => {
  const now = Date.now() / 1000;
  const t24h = trades.filter(t => t.timestamp > now - 86400);
  const cur = trades[trades.length - 1];
  const first = t24h[0] || cur;
  const price = cur?.priceUsd || 0;
  res.json({
    price, priceEth: cur?.priceEth || 0,
    change24h: first?.priceUsd ? ((price - first.priceUsd) / first.priceUsd * 100) : 0,
    volume24h: t24h.reduce((s, t) => s + t.volumeUsd, 0),
    ethPrice: ethPriceUsd, trades24h: t24h.length, totalTrades: trades.length,
    mcap: circulatingSupply * price, fdv: TOTAL_SUPPLY * price,
    tvl: poolLiquidity.eth * ethPriceUsd + poolLiquidity.agc * price,
    circulatingSupply, totalSupply: TOTAL_SUPPLY,
    poolEth: poolLiquidity.eth, poolAgc: poolLiquidity.agc,
    loading: loadingProgress
  });
});

app.get('/api/candles', (req, res) => {
  const map = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400 };
  res.json(buildCandles(map[req.query.interval] || 300));
});

app.get('/api/trades', (req, res) => {
  res.json(trades.slice(-(parseInt(req.query.limit) || 100)).reverse());
});

app.get('/api/holders', async (req, res) => res.json(await getTopHolders()));

app.get('/api/wallet-trades/:address', async (req, res) => {
  const addr = req.params.address.toLowerCase();
  try {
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

    const seen = new Set();
    const result = [];
    for (const t of [...buys.transfers, ...sells.transfers]) {
      if (seen.has(t.hash)) continue;
      seen.add(t.hash);
      const isBuy = t.from.toLowerCase() === LIKWID_POOL;
      const match = trades.find(tr => tr.txHash === t.hash);
      result.push({
        txHash: t.hash,
        timestamp: Math.floor(new Date(t.metadata.blockTimestamp).getTime() / 1000),
        isBuy, agcAmount: isBuy ? parseFloat(t.value) : -parseFloat(t.value),
        priceUsd: match?.priceUsd || 0, volumeEth: match?.volumeEth || 0
      });
    }
    res.json(result.sort((a, b) => a.timestamp - b.timestamp));
  } catch { res.json([]); }
});

app.get('/api/events', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  res.write('data: {"type":"connected"}\n\n');
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

// --- Startup ---
async function main() {
  console.log('AGC Tracker starting...');
  await updateEthPrice();
  await updatePoolInfo();
  await calibrateBlockTime();

  app.listen(PORT, () => console.log(`\n  AGC Tracker: http://localhost:${PORT}\n`));
  await loadHistory(HISTORY_HOURS);

  setInterval(pollNewTrades, POLL_INTERVAL);
  setInterval(calibrateBlockTime, 60000);
  setInterval(updateEthPrice, 300000);
  setInterval(updatePoolInfo, 60000);
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
