#!/usr/bin/env node
// Deploys a prebuilt OpenSEO (from `vite build`) onto an EXISTING Cloudflare
// self-host install with Wrangler, from Cloudflare Workers Builds.
//
// Why this exists: the upstream self-host deploy (Alchemy) keeps its state on
// the machine that first deployed. This script instead reuses the resources
// that are already live (same Worker names, D1, KV, R2, Durable Objects,
// workflows, custom domain), so updating is just "Sync fork" on GitHub.
//
// It only adds files; nothing upstream is edited, so "Sync fork" never
// conflicts. Account details come from build variables, not from this repo.
//
// Secrets (DATAFORSEO_API_KEY, Google keys, ...) are not touched: Wrangler
// keeps a Worker's existing secrets on deploy.
//
// Usage (after `vite build`):
//   node cloudflare-builds/deploy.mjs            # D1 migrations + deploy both
//   DEPLOY_MODE=upload node cloudflare-builds/deploy.mjs  # upload versions only
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const env = (name, fallback) => {
  const value = (process.env[name] ?? fallback ?? "").trim();
  if (!value) throw new Error(`Missing build variable ${name}`);
  return value;
};
const optional = (name) => (process.env[name] ?? "").trim();

const STAGE = env("OPENSEO_STAGE", "selfhost");
const APP = env("OPENSEO_APP_WORKER", `open-seo-${STAGE}`);
const AUDIT = env("OPENSEO_AUDIT_WORKER", `${APP}-audit`);
const D1_ID = env("OPENSEO_D1_ID");
const D1_NAME = env("OPENSEO_D1_NAME", `open-seo-db-${STAGE}`);
const KV_ID = env("OPENSEO_KV_ID");
const OAUTH_KV_ID = env("OPENSEO_OAUTH_KV_ID");
const R2_BUCKET = env("OPENSEO_R2_BUCKET", `open-seo-r2-${STAGE}`);
const CUSTOM_DOMAIN = optional("OPENSEO_CUSTOM_DOMAIN");
const AUTH_MODE = env("AUTH_MODE", "cloudflare_access");
const WORKERS_DEV = optional("OPENSEO_WORKERS_DEV") !== "false";
const MODE = optional("DEPLOY_MODE") || "deploy";

// Plain-text vars the app reads. Secrets are never listed here.
const sharedVars = {
  AUTH_MODE,
  DATABASE_PROVIDER: "d1",
  OPENSEO_TELEMETRY_DISABLED: optional("OPENSEO_TELEMETRY_DISABLED") || "1",
};
const appVars = {
  ...sharedVars,
  AUDIT_BROWSER_RENDERING: "true",
  ...(AUTH_MODE === "cloudflare_access"
    ? { TEAM_DOMAIN: env("TEAM_DOMAIN"), POLICY_AUD: env("POLICY_AUD") }
    : {}),
  ...(optional("BETTER_AUTH_URL")
    ? { BETTER_AUTH_URL: optional("BETTER_AUTH_URL") }
    : {}),
};

const storage = {
  kv_namespaces: [{ binding: "KV", id: KV_ID }],
  d1_databases: [
    {
      binding: "DB",
      database_name: D1_NAME,
      database_id: D1_ID,
      migrations_table: "d1_migrations",
    },
  ],
  r2_buckets: [{ binding: "R2", bucket_name: R2_BUCKET }],
};

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const suffix = (name) => `${name}-${STAGE}`;

// Fields from the generated config that belong to the upstream hosted
// install and must not leak into a self-host deploy.
const strip = (config) => {
  for (const key of [
    "hyperdrive",
    "services",
    "routes",
    "route",
    "vars",
    "kv_namespaces",
    "d1_databases",
    "r2_buckets",
    "flagship",
    "unsafe",
    "env",
  ]) {
    delete config[key];
  }
  return config;
};

// Newer Wrangler builds can emit an `exports` map (for example for
// workflows). When one is present, Cloudflare checks Durable Objects
// against it instead of against `migrations`, and the two cannot be mixed.
// So list every local Durable Object class there as live SQLite storage and
// drop `migrations`. Nothing is renamed or deleted this way.
const useExports = (config, classes) => {
  if (!config.exports || Object.keys(config.exports).length === 0) return;
  // Keep workflow names in step with the self-host names set above.
  for (const [cls, entry] of Object.entries(config.exports)) {
    if (entry?.type !== "workflow") continue;
    const match = (config.workflows ?? []).find((w) => w.class_name === cls);
    if (match) config.exports[cls] = { ...entry, name: match.name };
  }
  for (const cls of classes) {
    config.exports[cls] = { type: "durable-object", storage: "sqlite" };
  }
  delete config.migrations;
};

// --- Audit worker ---------------------------------------------------------
const auditDir = "dist/open_seo_audit";
const audit = strip(read(join(auditDir, "wrangler.json")));
Object.assign(audit, storage, {
  name: AUDIT,
  workers_dev: false,
  keep_vars: true,
  vars: sharedVars,
  browser: { binding: "BROWSER" },
  workflows: (audit.workflows ?? []).map((w) => ({
    ...w,
    name: suffix(w.name),
  })),
});
useExports(audit, [
  ...new Set([
    ...(audit.migrations ?? []).flatMap((m) => m.new_sqlite_classes ?? []),
    ...(audit.durable_objects?.bindings ?? [])
      .filter((b) => !b.script_name)
      .map((b) => b.class_name),
  ]),
]);
const auditConfig = join(auditDir, "wrangler.selfhost.json");
writeFileSync(auditConfig, JSON.stringify(audit, null, 2));

// --- App worker -----------------------------------------------------------
const appDir = "dist/server";
const app = strip(read(join(appDir, "wrangler.json")));
const doClasses = (app.durable_objects?.bindings ?? []).map(
  (b) => b.class_name,
);
// The live install's Durable Object history is a single tag "v1" for
// SamChatAgent. Any class upstream adds later gets its own new tag, in the
// order upstream lists it. A class removed upstream stops the deploy rather
// than deleting its data.
const BASE_CLASS = "SamChatAgent";
if (!doClasses.includes(BASE_CLASS)) {
  throw new Error(
    `Upstream no longer lists the ${BASE_CLASS} Durable Object. Check the release notes before deploying.`,
  );
}
const migrations = [{ tag: "v1", new_sqlite_classes: [BASE_CLASS] }];
for (const cls of doClasses) {
  if (cls !== BASE_CLASS) {
    migrations.push({ tag: `v1-${cls}`, new_sqlite_classes: [cls] });
  }
}
Object.assign(app, storage, {
  name: APP,
  workers_dev: WORKERS_DEV,
  keep_vars: true,
  vars: appVars,
  kv_namespaces: [...storage.kv_namespaces, { binding: "OAUTH_KV", id: OAUTH_KV_ID }],
  services: [{ binding: "AUDIT_ENGINE", service: AUDIT }],
  workflows: (app.workflows ?? []).map((w) => ({
    ...w,
    name: suffix(w.name),
    ...(w.script_name ? { script_name: AUDIT } : {}),
  })),
  migrations,
  ratelimits: [
    { name: "MCP_RATE_LIMIT", namespace_id: "1001", simple: { limit: 5000, period: 60 } },
    { name: "AUTH_RATE_LIMIT", namespace_id: "1002", simple: { limit: 20, period: 60 } },
    { name: "SAVE_KEYWORDS_RATE_LIMIT", namespace_id: "1003", simple: { limit: 60, period: 60 } },
    { name: "CSP_REPORT_RATE_LIMIT", namespace_id: "1004", simple: { limit: 30, period: 60 } },
    { name: "EMBED_RATE_LIMIT", namespace_id: "1005", simple: { limit: 60, period: 60 } },
  ],
  ...(CUSTOM_DOMAIN
    ? { routes: [{ pattern: CUSTOM_DOMAIN, custom_domain: true }] }
    : {}),
});
useExports(
  app,
  (app.durable_objects?.bindings ?? [])
    .filter((b) => !b.script_name)
    .map((b) => b.class_name),
);
const appConfig = join(appDir, "wrangler.selfhost.json");
writeFileSync(appConfig, JSON.stringify(app, null, 2));

// D1 migrations use the same wrangler-compatible table as Alchemy.
const d1Config = "wrangler.d1.selfhost.json";
writeFileSync(
  d1Config,
  JSON.stringify(
    {
      name: APP,
      compatibility_date: app.compatibility_date,
      d1_databases: [
        { ...storage.d1_databases[0], migrations_dir: "drizzle/sqlite" },
      ],
    },
    null,
    2,
  ),
);

// Workers Builds pins Wrangler to the connected (app) Worker. The audit
// worker and the D1 step run without that pin.
const wrangler = (args, { pinned = false } = {}) => {
  console.log(`\n$ wrangler ${args.join(" ")}`);
  const childEnv = { ...process.env };
  if (!pinned) {
    delete childEnv.WRANGLER_CI_MATCH_TAG;
    delete childEnv.WRANGLER_CI_OVERRIDE_NAME;
  }
  execFileSync("pnpm", ["exec", "wrangler", ...args], {
    stdio: "inherit",
    env: childEnv,
  });
};

if (MODE === "config") {
  console.log("Wrote", auditConfig, appConfig, d1Config);
} else if (MODE === "upload") {
  const msg = ["--message", "Workers Builds upload (not deployed)"];
  wrangler(["versions", "upload", "-c", auditConfig, ...msg]);
  wrangler(["versions", "upload", "-c", appConfig, ...msg], { pinned: true });
} else {
  wrangler(["d1", "migrations", "apply", "DB", "--remote", "-c", d1Config]);
  // Audit first: the app binds to its workflow and entrypoint.
  wrangler(["deploy", "-c", auditConfig]);
  wrangler(["deploy", "-c", appConfig], { pinned: true });
}
