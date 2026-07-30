# Production deployment

The production layout deliberately separates the credential-bearing API from the Docker-socket-bearing Sandbox Worker.

- `web`: static human control plane, only bound to host loopback;
- `api`: SQLite, Vault, auth, Harness and MCP proxy; no Docker socket;
- `opencode`: optional Headless Runtime sidecar; receives only an internal model-proxy token, never the provider API key, and keeps built-in tools disabled until Ark Tool Bridge exists;
- `worker`: no Vault master key, model Credential or MCP Credential; owns Docker execution and the shared workspace volume, and transiently receives explicitly bound ENV values for one command;
- host Nginx: TLS, `/ark/` path routing, security headers and login rate limiting.

## Deploy

1. Copy `.env.production.example` to `.env.production` and generate all secret values.
2. Ensure `ARK_HOST_DATA_DIR` is the absolute host path to `deploy/data`.
3. Run `./deploy.sh` from this directory. It backs up SQLite, completely stops
   and removes the previous Compose stack and Session runtime containers, then
   builds and starts exactly one new stack. Bind-mounted data and backups are
   retained. This intentionally trades a short outage for predictable memory
   use on a small host; do not deploy with a second `docker compose up` command.
4. Make the existing catch-all Nginx server also listen on loopback port `8088`,
   then install `nginx-snowmountain-ark-acme.conf`. This preserves the server's
   existing direct-IP routes while giving the exact IP vhost ownership of ACME.
5. Obtain a trusted short-lived IP certificate with Certbot 5.4 or newer:

   ```sh
   docker run --rm \
     -v /etc/letsencrypt:/etc/letsencrypt \
     -v /var/www/certbot:/var/www/certbot \
     certbot/certbot:latest certonly --preferred-profile shortlived \
     --webroot --webroot-path /var/www/certbot --ip-address 106.14.73.99
   ```

6. Install `nginx-snowmountain-ark.conf` and schedule
   `renew-certificate.sh` daily. IP certificates are intentionally valid for
   about six days, so automated renewal is mandatory.

The resulting control plane is `https://106.14.73.99/ark/`. Keep the generated
administrator password outside the repository and deliver it through a
separate secret channel.

If a cloud-provider edge policy closes public TLS before it reaches Nginx, a
Cloudflare Quick Tunnel can provide an immediate trusted HTTPS acceptance URL:

```sh
docker run -d --name snowmountain-ark-tunnel --restart unless-stopped \
  --network host cloudflare/cloudflared:latest tunnel --no-autoupdate \
  --url https://127.0.0.1:443 --no-tls-verify
docker logs snowmountain-ark-tunnel
```

Quick Tunnel hostnames are ephemeral and intended for acceptance testing. A
stable production hostname requires a named Cloudflare Tunnel or a controlled,
compliant domain; neither should be silently inferred from source code.

The Quick Tunnel container is not part of the application Compose stack and is
left running by `deploy.sh`. Keeping that one connector alive preserves its
temporary hostname while the application behind it is replaced. If the tunnel
container restarts, Cloudflare assigns a different random hostname.

The app is built with `VITE_BASE_PATH=/ark/` and `VITE_API_URL=/ark`. The API and Worker have no public host ports.

If the host must use an existing HTTP egress proxy to reach its model provider,
set `OUTBOUND_PROXY_URL` (for example `http://host.docker.internal:7890`). Node's
model requests use that proxy, while Compose-internal services remain covered by
`OUTBOUND_NO_PROXY`. Do not copy the proxy setting into the Worker unless its
sandbox network policy explicitly calls for it.

## Market instance

Ark consumes a separately deployed Snowmountain Market instance. Production
should set `MARKET_INDEX_URL` to an endpoint reachable from the API container;
`MARKET_PUBLIC_URL` is the human-facing site opened by the console. They are
deliberately separate because the server may use an internal mirror while
humans browse the public GitHub Pages deployment.

On a host that cannot establish outbound TLS to GitHub Pages, build the Market
repository, serve its `dist/` directory from an independent static container on
the `snowmountain-ark_default` network, and use:

```env
MARKET_INDEX_URL=http://snowmountain-market/api/catalog.json
MARKET_PUBLIC_URL=https://xiamu-ssr.github.io/snowmountain-market/
```

An unreachable Market is an integration failure, not an indication that the
Git-first repository or its deployment does not exist.

## Backup

`backup.sh` uses SQLite's online backup command and retains 14 days by default. Schedule it from the host; never copy only the main database file while WAL writes are active.

Example root crontab:

```cron
17 2 * * * /opt/snowmountain-ark/deploy/backup.sh >>/var/log/snowmountain-ark-backup.log 2>&1
31 3 * * * /opt/snowmountain-ark/deploy/renew-certificate.sh >>/var/log/snowmountain-ark-certbot.log 2>&1
```

Restore by stopping the Compose stack, copying one backup to
`deploy/data/snowmountain.db`, removing stale `-wal`/`-shm` siblings, and
starting the stack. The queue retains jobs that were still queued; jobs that
had begun execution are marked failed after restart and require an explicit
retry so tool side effects are never silently replayed.

## Breaking data upgrades

Ark does not keep old resource shapes alive with runtime compatibility code.
For a breaking schema change, take an online backup and either run the release's
one-shot migration or explicitly reset Managed Data before starting the new API.
The reset keeps users, audit records, model Endpoints and Runtime Profiles, but
deletes Agents, Sessions, Environments, Memory, Vault/Credentials, API Keys,
Agent versions, Session events, queued jobs and Session workspaces.

```sh
./backup.sh
docker compose --env-file .env.production -f docker-compose.prod.yml stop web opencode api
docker compose --env-file .env.production -f docker-compose.prod.yml run --rm --no-deps api \
  node apps/api/dist/reset-managed-data.js --confirm=RESET
docker compose --env-file .env.production -f docker-compose.prod.yml up -d api opencode web
```

The stock-research reset additionally requires `WIND_API_KEY` in the one-shot
container environment. It validates the key before deleting existing Managed
Data, then encrypts it into one Vault Credential; the value is never printed.

Never add a frontend default-value shim or API dual-read path as a substitute
for that deployment step.

## Security invariants

- only host Nginx and loopback port `4311` are reachable from outside the Compose network;
- the API container has Vault/model secrets and no Docker Socket;
- the Worker has the Docker Socket but cannot enumerate/decrypt Vault; it may only receive the current Session command's explicitly bound ENV values;
- Session sandboxes default to bridge networking and can be set to `networkMode=deny`; they use a read-only rootfs, dropped capabilities,
  `no-new-privileges`, PID/CPU/memory/runtime limits and one persistent Session workspace;
- MCP/model secrets never enter Worker or Sandbox; ENV values never enter persistent container configuration, though code in the command can read them;
- control-plane writes require an authenticated SameSite cookie plus a CSRF token;
- audit records contain actor, route, result, source IP and request ID, never passwords, prompts or tokens.
