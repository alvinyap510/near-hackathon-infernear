# InferNear docs site

The documentation at `https://docs.infernear.dev`: guides, the API reference and the specs, as Markdown pages built into a static site with [VitePress](https://vitepress.dev).

## Build and preview

Node 22.18 or newer (24.22.1 was used). From `docs-site/`:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run build
pnpm run preview
```

`pnpm run build` writes the static site to `.vitepress/dist` and fails on a dead internal link. `pnpm run dev` serves the pages with live reload.

## Layout

| Path | What |
|---|---|
| `index.md`, `overview/` | Welcome, vision, how it works |
| `getting-started/`, `using-the-api/` | Quickstart, keys, both call modes, models, API reference |
| `credits/`, `accounts/`, `concepts/` | Credits, vaults, purchases, linked wallets, NEAR Intents, privacy and trust |
| `specs/` | Units and identifiers, the ledger, the vaults, the gateway, the keeper, wallet proofs |
| `reference/` | Live deployments, verification, known limits, FAQ |
| `.vitepress/config.ts` | Navigation, sidebar, search |
| `.vitepress/theme/` | The InferNear theme (palette, fonts, tables, code, callouts) and the animated SVG diagrams, as Vue components placed in the pages with one tag each. They hold still for readers who ask for reduced motion |
| `public/` | Logo and favicon |

The pages restate what the root README, `docs/interfaces.md` and the component READMEs say. When those change, change the page too.

## Deployment

A static deployment of `.vitepress/dist` (Vercel reads `vercel.json`).
