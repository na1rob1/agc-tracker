# AGC On-Chain Tracker

Local DEX Screener-style dashboard for the [Agent Genesis (AGC)](https://likwid.fi) token on Base chain. Price and chart data built from raw on-chain swap events. Holder addresses sourced from BaseScan, balances verified on-chain.

![AGC Tracker](https://img.shields.io/badge/Base-Chain-blue) ![Node.js](https://img.shields.io/badge/Node.js-20+-green)

## Features

- **Candlestick chart** with 1m / 5m / 15m / 1H / 4H intervals (TradingView Lightweight Charts)
- **Price / MCap / FDV** chart mode toggle
- **Live trade feed** with buy/sell side, price, amount, USD total, BaseScan links
- **Top 30 holders** with balances, USD value, % of supply (addresses from BaseScan, balances verified on-chain)
- **Wallet filter** — enter any address to see their buy/sell markers on the chart
- **Stats bar** — price, 24h change, volume, MCap, FDV, TVL, circulating supply, pool composition
- **Time range selector** — 1H / 4H / 12H / 1D / ALL
- **UTC timezone selector** — auto-detects local timezone
- **Live updates** via SSE, polls every 15 seconds
- **24h history** loads in ~15 seconds (1000+ trades)

## How it works

1. Fetches swap events from the Likwid pool contract on Base (`0x065d449ec9d139740343990b7e1cf05fa830e4ba`)
2. Decodes ETH/AGC amounts from the custom swap event (`0x9cabf96bbc00f3f126d1b309884416fe322227e57a50b1da86a5e142c78bb696`)
3. Builds OHLCV candles from individual trades
4. Holder data: scrapes top addresses from BaseScan, verifies balances on-chain via `balanceOf()`
5. Uses `mainnet.base.org` (public RPC) for history + live polling, Alchemy for holder balances

## Quick start

```bash
cd agc-tracker
cp .env.example .env
# Edit .env with your Alchemy Base RPC URL
npm install
npm start
# Open http://localhost:3456
```

## Docker

```bash
docker build -t agc-tracker ./agc-tracker
docker run -e RPC_URL=https://base-mainnet.g.alchemy.com/v2/YOUR_KEY -p 3456:3456 agc-tracker
```

## Environment

| Variable | Description |
|----------|-------------|
| `RPC_URL` | Alchemy Base mainnet RPC URL (used for holder balances) |

The public Base RPC (`mainnet.base.org`) is used for swap event history and live polling — no API key needed for core functionality.

## Architecture

```
agc-tracker/
  server.js          Node.js backend (Express, RPC queries, candle building)
  public/
    index.html        Single-file frontend (chart, trades, holders)
  .env.example        Environment template
```

**Data flow:**
```
Base chain (mainnet.base.org)
  -> eth_getLogs (swap events, 2000-block chunks)
  -> decode amounts + estimate timestamps
  -> build OHLCV candles
  -> serve via Express API
  -> TradingView Lightweight Charts in browser
```

## Context

This tool was built during a research/DD session to analyze the AGC token when DexScreener and other chart tools didn't support it. The Likwid protocol uses Uniswap V4 hooks with a custom pool contract, so standard DEX aggregators can't parse the swap events.

Key findings from the research:
- AGC uses "Proof of Agent" mining (LLM puzzle solving)
- 21B max supply (confirmed via `MAX_SUPPLY()` on contract), ~3.15B circulating
- Swaps go through Likwid's own pool contract, not the standard V4 PoolManager
- Custom swap event signature with signed ETH/AGC amounts

## License

MIT
