// A database and a cache of their own for the browser tests and the screenshots, so that neither touches the
// development data. Used by scripts/e2e.mjs and scripts/screenshots.mjs.
//
// The database is created and migrated at the start and dropped at the end. It is made inside the Compose PostgreSQL
// that `mise run db:up` starts (the same on a developer machine and on the CI runner). The bootstrap superuser only creates
// and drops it; the database belongs to the owner role (not a superuser, no BYPASSRLS), which migrates it, so forced
// row-level security binds the migrations' functions as in production. The backend connects to it as the restricted
// application role, so its start-up role check passes as in production. The name carries
// the Compose project's hash, so two worktrees (each has its own PostgreSQL anyway) can never share one.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

const repoRoot = new URL("../../", import.meta.url).pathname;
const backendDir = new URL("../../backend/", import.meta.url).pathname;
const env = process.env;

const owner = env.POSTGRES_OWNER_USER ?? "homeganizr_owner";
const ownerPassword = env.POSTGRES_OWNER_PASSWORD ?? "homeganizr_owner";
const appUser = env.POSTGRES_APP_USER ?? "homeganizr_app";
const appPassword = env.POSTGRES_APP_PASSWORD ?? "homeganizr_app";
const port = env.POSTGRES_PORT ?? "5432";
// Valkey database 0 is the development one; the runs use this one and empty it at both ends.
const cacheIndex = "1";

/** `homeganizr_e2e` in the main checkout, `homeganizr_e2e_<hash of the Compose project>` in a linked worktree. */
function databaseName(base) {
  const project = env.COMPOSE_PROJECT_NAME;
  const suffix =
    project && project !== "homeganizr" ? `_${createHash("sha256").update(project).digest("hex").slice(0, 8)}` : "";
  return `${base}${suffix}`;
}

function compose(args, input) {
  const result = spawnSync("docker", ["compose", ...args], { cwd: repoRoot, input, encoding: "utf8", env });
  if (result.status !== 0)
    throw new Error(`docker compose ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return result.stdout;
}

// Bootstrap superuser (POSTGRES_USER): the only thing here that needs it is creating and dropping the scratch database and granting
// CONNECT; everything else runs as the owner or the application role.
function psql(sql) {
  compose(
    ["exec", "-T", "postgres", "sh", "-c", 'psql -v ON_ERROR_STOP=1 -q --username "$POSTGRES_USER" --dbname postgres'],
    sql,
  );
}

function migrate(name) {
  return new Promise((resolve, reject) => {
    const child = spawn("go", ["run", "./cmd/homeganizr", "migrate", "up"], {
      cwd: backendDir,
      stdio: "inherit",
      env: {
        ...env,
        HOMEGANIZR_MIGRATE_DATABASE_URL: `postgres://${owner}:${ownerPassword}@localhost:${port}/${name}?sslmode=disable`,
        HOMEGANIZR_MIGRATE_APP_ROLE: appUser,
      },
    });
    child.once("error", reject);
    child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`migrate up exited with ${code}`))));
  });
}

function flushCache() {
  compose(["exec", "-T", "valkey", "valkey-cli", "-n", cacheIndex, "flushdb"]);
}

/**
 * Creates and migrates the scratch database (dropping a leftover of a crashed run first) and empties the scratch cache.
 * Returns the environment the backend needs to use them, and `drop()` to remove them.
 */
export async function createScratch(base) {
  const name = databaseName(base);
  psql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);\nCREATE DATABASE "${name}" OWNER "${owner}";\n`);
  const drop = () => {
    try {
      psql(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE);\n`);
      flushCache();
    } catch (error) {
      console.error(`could not clean up ${name}: ${error.message}`);
    }
  };
  try {
    await migrate(name);
    // the app role may connect to it (the migration grants the tables' rights to the role)
    psql(`GRANT CONNECT ON DATABASE "${name}" TO "${appUser}";\n`);
    flushCache();
  } catch (error) {
    drop();
    throw error;
  }
  const valkey = new URL(env.HOMEGANIZR_VALKEY_URL ?? `redis://localhost:${env.VALKEY_PORT ?? "6379"}/0`);
  valkey.pathname = `/${cacheIndex}`;
  return {
    name,
    drop,
    env: {
      HOMEGANIZR_DATABASE_URL: `postgres://${appUser}:${appPassword}@localhost:${port}/${name}?sslmode=disable`,
      HOMEGANIZR_MIGRATE_DATABASE_URL: `postgres://${owner}:${ownerPassword}@localhost:${port}/${name}?sslmode=disable`,
      HOMEGANIZR_VALKEY_URL: valkey.toString(),
    },
  };
}
