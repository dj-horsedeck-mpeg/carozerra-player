# Third-Party Notices & Upstream Attributions

This project incorporates algorithms, binary format specifications, and architectural
patterns inspired by or adapted from the following MIT-licensed open-source projects:

---

## 1. Carozerra (`https://github.com/youxufkhan/carozerra`)
- **License:** MIT License
- **Adapted Patterns:**
  - `.lkd` (`zLKD` + gzip + tar + 24-bit BGR BMP) animation binary decoder/encoder (`packages/faceplate/src/lkd/`)
  - Normalized 1559×503 DEH-P7600MP faceplate hitbox coordinates (`packages/core/src/faceplate/geometry.ts`)
  - 256×64 discrete-cell OEL phosphor bloom, scanline, and HUD cutout rendering concepts (`packages/faceplate/src/oel/`)
- **Note:** Non-MIT assets from `carozerra` (`pioneer.png` product photography, `Smallest Pixel-7` font, and community Pioneer `.lkd` disc files) are **not** included in this repository.

## 2. Soranix (`https://github.com/mixooo/Soranix`)
- **License:** MIT License
- **Adapted Patterns:**
  - Spotify Web API concurrency spacing (`reqSlot`), rolling 30-minute endpoint budgets (`BUDGET`), persistent `429` `Retry-After` / `QUOTA_EXCEEDED` cooldowns, and LRU response caching (`packages/core/src/spotify/rate-limiter.ts`)
  - Cross-service track matching heuristics (`scoreTrackMatch`, version tag filtering, ATV preference) (`packages/core/src/matching/track-matcher.ts`)
  - Zero-dependency local audio tag parser and `127.0.0.1` HTTP byte-range streamer (`apps/desktop/src/main/local-tags.ts`, `local-library.ts`)
  - `BUILD_FLAVOR=personal`-gated hidden web session / YouTube Music RPC bridge patterns (`apps/desktop/src/main/personal/`)

## 3. Aurral & Aurral Pocket (`https://github.com/lklynet/aurral`, `https://github.com/dylfrancis/aurral-pocket`)
- **License:** MIT License
- **Adapted Patterns:**
  - Unified multi-source playlist import & provider abstraction concepts
  - Planned mobile CarPlay / Android Auto template architecture and offline lookahead caching design (`docs/ARCHITECTURE_PLAN.md`)
