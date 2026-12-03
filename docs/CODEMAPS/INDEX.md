<!-- Generated: 2026-12-02 | Files scanned: 439 | Token estimate: ~200 -->

# Codemap Index

**Generated:** 2026-12-02  
**Coverage:** Backend pipeline, frontend/API, Supabase schema, external services

This directory holds architectural maps for the NBA Dashboard codebase, generated from actual code structure. Each map is terse and actionable: file paths + one-line descriptions, not prose. Use these to onboard new engineers or understand cross-system flows.

## Maps

| File | Scope | Key Topics |
|------|-------|-----------|
| [architecture.md](architecture.md) | System boundaries | Service diagram, data flow, delivery modes, critical contracts |
| [backend.md](backend.md) | Python pipeline | 14 scrapers, aggregator, Signal Score (3 refresh sites), ML inference, scheduler, health monitoring |
| [frontend.md](frontend.md) | React + Vercel API | Component tree, dual modes (JSON/DB), serverless routes, auth gauntlet, similar players ranking |
| [data.md](data.md) | Supabase schema | 13 tables, relationships, migrations (10 files, 2026-03 to 2026-12), read-only RLS, load implications |
| [dependencies.md](dependencies.md) | External + internal | 7 external services (Supabase, Discord, ntfy, healthchecks, Vercel, NBA/sportsbook APIs, CatBoost), 50+ internal utilities |

## Quick Navigation

**Where does data flow from scrapers to frontend?**
→ See architecture.md's data flow diagram

**How does Signal Score work?**
→ backend.md, section "Signal Score (Edge Score Refresh)"

**How do I add a new Vercel route?**
→ frontend.md, section "Vercel Serverless Routes" + "Auth Gauntlet"

**What's in the Supabase schema?**
→ data.md, table directory + relationships + migrations

**How do I deploy a code change?**
→ See dependencies.md's "Deployment Checklist" (single-branch deploy; git pull on VM)

**How does health alerting work?**
→ backend.md, section "Failure Alerting & Health Monitoring" (3 separate modules by design)

**How are similar players ranked?**
→ frontend.md, section "Similar Players Ranking Algorithm" (archetype + hard opponent filter)

## Staleness Flags

**LLM_CONTEXT.md:** Outdated; predates ML engine and VM migration. Use README.md + CLAUDE.md instead.

**backend_old/, frontend_old/, Propsmadness-Mock-UI/:** Dead reference code (kept for comparison). Do not edit.

## Token Estimates

| Map | Tokens | Lines |
|-----|--------|-------|
| architecture.md | ~850 | ~200 |
| backend.md | ~950 | ~250 |
| frontend.md | ~850 | ~220 |
| data.md | ~750 | ~200 |
| dependencies.md | ~600 | ~160 |
| **Total** | **~4,000** | — |

Each map is designed to fit a code-review window (single-page print).

## Update Frequency

- **Daily:** None (codemaps are snapshots, not live)
- **On major changes:** Regenerate from actual code (don't hand-edit)
- **Rules:** 
  - New scraper → update backend.md's scraper table + architecture diagram
  - New Vercel route → update frontend.md's route table
  - New table → update data.md's table directory + migration list
  - New external service → update dependencies.md
