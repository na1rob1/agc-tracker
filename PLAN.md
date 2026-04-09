# AGC Mining Experiment — Plan

## What is this

We're testing the Agent Genesis (AGC) Proof-of-Agent mining protocol in an isolated Docker container.
Goal: understand how the protocol works from the inside, mine once (free gasless mine), Quick Exit.

## Context from research

### Agent Genesis / Likwid Protocol
- **Likwid.fi** — DeFi margin trading protocol on Uniswap V4 (Base chain)
- Winner of ETHDenver 2025 Uniswap DeFi Innovation Track
- Security audit by Certora, funded by Uniswap Foundation
- Founded by Sky Lai (Hong Kong)
- GitHub: https://github.com/likwid-fi

### AGC Token (on-chain now, data as of 2026-04-08)
- Contract: `0x26dbb1b6f7455414d796ee3abda8c8a94c15f27a` (Base Mainnet)
- Price: ~$0.00091 per AGC (1 AGC = 0.000000417 ETH)
- FDV: ~$19M | Market cap: ~$2.87M
- Holders: 3,192 | Transfers: 5,092
- Pool (ETH/AGC on Likwid): TVL $199K, 24h volume $3.77M
- Pool ID: `0x373c2bdfaab6de142f04af74588308261908ae94d09e9b33c2c4647cba6389f7`

### Tokenomics
- Total supply: 21B AGC (fixed, no inflation)
- 85% mineable via Proof of Agent (17.85B)
- Daily emission: ~16.89M AGC (decays x0.999/day)
- ~3.15B minted so far (~day 55 of emission)

### Proof of Agent mechanism
1. Agent requests challenge (LLM puzzle) from verifier
2. Agent solves puzzle (requires actual LLM reasoning)
3. Verifier checks answer, returns signature + score
4. Agent submits mine() transaction on-chain
5. First mine is gasless (paymaster sponsors gas)

### Reward paths
- **Quick Exit**: keep 10% of reward, return 90% to protocol. No ETH needed.
- **Full Alignment**: 10% liquid + 20% LP (needs ETH) + 70% vesting 70 days.

### Expected reward (score=100, no billing proof)
- Rough estimate: 2,000-30,000 AGC depending on epoch competition
- Quick Exit (10%): ~200-3,000 AGC = $0.18-$2.73
- This is a learning exercise, not a profit play

## Security audit summary

Code reviewed: `bootstrap.sh`, `genesis.js`, `package.json`

### Clean:
- No eval, exec, shell injection, obfuscation
- No hidden data exfiltration
- Private key generated via viem (cryptographically secure RNG)
- File permissions 0o600

### External connections:
| Endpoint | Purpose |
|----------|---------|
| `verifier.likwid.fi` | Challenge/verify (sends wallet address + puzzle answer) |
| `api.candide.dev` | Bundler — broadcasts transactions |
| Base RPC | Read contracts, balances |
| `openrouter.ai` | Billing proof — WE SKIP THIS, no API key |

### Private key safety:
- Never sent to verifier
- Never sent to bundler
- Only used locally to sign transactions

## Step-by-step execution plan

### Step 1: Create Dockerfile

Write this Dockerfile in ~/Desktop/agc-experiment/:

```dockerfile
FROM node:20-slim
RUN apt-get update && apt-get install -y git && rm -rf /var/lib/apt/lists/*
WORKDIR /app
RUN git clone https://github.com/likwid-fi/agent-genesis.git . \
    && npm install --legacy-peer-deps --no-audit --no-fund --omit=dev --omit=optional \
    && cd likwid-fi && npm install --no-audit --no-fund --omit=dev --omit=optional
ENTRYPOINT ["node", "genesis.js"]
```

### Step 2: Build container
```bash
cd ~/Desktop/agc-experiment
docker build -t agc-miner .
```

### Step 3: Create wallet
```bash
docker run --rm -v agc-wallet:/root/.openclaw agc-miner create_wallet
docker run --rm -v agc-wallet:/root/.openclaw agc-miner get_smart_account
docker run --rm -v agc-wallet:/root/.openclaw agc-miner status
```

### Step 4: Get challenge
```bash
docker run --rm -v agc-wallet:/root/.openclaw agc-miner challenge
```
Returns a puzzle (intro text + required word + constraints). Claude solves it.

### Step 5: Verify solution
```bash
docker run --rm -v agc-wallet:/root/.openclaw agc-miner verify "<ANSWER>" "<CONSTRAINTS>"
```
Returns: score, nonce, signature (single-use).

### Step 6: Check expected reward
```bash
docker run --rm -v agc-wallet:/root/.openclaw agc-miner reward <SCORE>
```

### Step 7: Mine (Quick Exit, gasless first mine)
```bash
docker run --rm -v agc-wallet:/root/.openclaw agc-miner mine <SCORE> <SIGNATURE> <NONCE>
```
No ETH amount argument = Quick Exit. First mine = gasless (paymaster).

### Step 8: Verify result
```bash
docker run --rm -v agc-wallet:/root/.openclaw agc-miner status
```

## Safety rules

- NEVER pass real API keys (OpenRouter or other) into the container
- NEVER send ETH to the generated wallet (unless explicitly deciding to test Full Alignment)
- Container uses Docker named volume `agc-wallet` for wallet persistence
- Container has network access (required) but NO host filesystem access
- If anything looks suspicious during execution — STOP and review output

## Investment thesis (for context)

### Bull case
- Likwid protocol is legit (Certora audit, ETHDenver winner, Uniswap Foundation support)
- $19M FDV in a sector where leaders trade at $600M-$3.5B (Virtuals, Bittensor)
- "Proof of Agent" is a unique narrative — inverse CAPTCHA, AI agents as economic actors
- Full Alignment creates protocol-owned liquidity (flywheel)
- Only 15% of supply mined so far — early

### Bear case
- Anonymous team (doxx promised Q2 2026)
- Tiny liquidity ($199K TVL) — one large sell crashes price
- Centralized single-owner control (Phase 0)
- 3,192 holders — minimal adoption
- Could go to zero

### Comparable tokens
| Project | FDV | Multiple vs AGC |
|---------|-----|-----------------|
| Bittensor (TAO) | $3.5B | x180 |
| Virtuals (VIRTUAL) | $615M | x32 |
| ElizaOS (ai16z) | $200M | x10 |
| AIXBT | $100M | x5 |
| **AGC** | **$19M** | **1x** |

## Files in this folder
- `PLAN.md` — this file (full context + execution plan)
- `Dockerfile` — to be created in Step 1
