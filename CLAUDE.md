# AGC Mining Experiment

Read PLAN.md first — it contains full context from prior research session.

## What we're doing
Testing Agent Genesis (AGC) Proof-of-Agent mining in a Docker container.
One mine, Quick Exit, gasless. Educational/research purpose.

## Rules
- Everything runs inside Docker container — never on host
- Never pass API keys into container
- Never send real ETH unless user explicitly decides to
- If any command output looks suspicious — stop and show user before continuing
- Follow PLAN.md step by step

## Quick reference
- Repo: https://github.com/likwid-fi/agent-genesis
- Token: 0x26dbb1b6f7455414d796ee3abda8c8a94c15f27a (Base)
- Verifier: verifier.likwid.fi
- Whitepaper: https://raw.githubusercontent.com/likwid-fi/agent-genesis/refs/heads/main/agc_whitepaper_en.md
