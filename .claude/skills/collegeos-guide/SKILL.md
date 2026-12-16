---
name: collegeos-guide
description: Quick start for CollegeOS (college discovery and admissions intelligence: React/Vite frontend, Node/Express backend, Postgres with pgvector). Use before changing code in this repo; CLAUDE.md holds the full project memory and wins over this file.
---

# CollegeOS: working guide

Read `CLAUDE.md` first. It is the detailed project memory (schema status, dead code, gotchas) and takes priority over this file. This guide only gets you running.

## What it is

College discovery, recommendations and admissions chancing for global applicants, with first-class support for students applying from India. About 8,200 institutions, a calibrated chancing model with a heuristic fallback, and a multi-stage recommendation pipeline using pgvector.

- Frontend: React + TypeScript + Vite + Tailwind at the repo root.
- Backend: Node.js/Express in `backend/` (deployed on Render).
- Data: canonical schema (`canonical.*`), scrapers in `scraper/` and `scrapers/` (see CLAUDE.md for which one works).

## State

Active. In Dec 2026 the database is moving from Supabase to Neon (PR 193 merged with copy scripts and a runbook); PR 194 (trust Supabase's root CA so Render deploys) was open on 16 Dec. The repo has 140+ branches, most stale; do not assume a branch is current.

## Setup and run

```bash
cp .env.example .env            # fill in database and API keys locally
npm install
npm run dev                     # frontend
cd backend && npm install && npm run dev
```

## Checks (run before pushing)

```bash
npm run lint
npm run typecheck
npm test
npm run build
npm run runtime-check
```

## Rules for this repo

- Before adding a migration, check the live `migrations` table's highest number, not just `main`; branches have been ahead before.
- Integer booleans (`is_active = 1`) and JSON stored as TEXT are deliberate for now. Do not convert without a coordinated migration and frontend change.
- Do not change scheduled scraper workflows without his sign-off; they write to the live database.
- Never grep `backend/data/`, `tmp/` or `node_modules/` in full.
- Do not quote user numbers for the older CollegeApp project without checking them with him.

## Related repos

The index of all of Chaitanya's repos, with what each does and how they connect, is at https://github.com/ultramagnus23/ultramagnus23/blob/main/.claude/skills/ultramagnus23-repos/SKILL.md.

Last checked: 16 Dec 2026. If a command here fails, trust the README and CI over this file, then fix this file in the same PR.
