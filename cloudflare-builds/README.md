# Cloudflare Workers Builds deploy (this fork)

This fork deploys itself to an existing OpenSEO self-host install on Cloudflare
whenever `main` changes.

**To update OpenSEO:** open this repo on GitHub and press **Sync fork** →
**Update branch**. Cloudflare builds and deploys it in a few minutes.

**To roll back:** Cloudflare dashboard → Workers → the worker → Deployments →
pick an earlier version → Deploy.

How it works:

- Build command: `pnpm install --frozen-lockfile && pnpm build:report-widgets && pnpm exec vite build --mode selfhost`
- Deploy command: `node cloudflare-builds/deploy.mjs`
- `deploy.mjs` writes Wrangler configs that point at the live Worker names,
  D1 database, KV namespaces, R2 bucket, workflows and custom domain, applies
  new D1 migrations, then deploys the audit worker and the app worker.
- Account details (resource IDs, Access audience) are Workers Builds
  variables, not files in this repo. Secrets stay on the Workers untouched.

Nothing upstream is changed, so syncing the fork never conflicts.
