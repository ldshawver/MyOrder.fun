# Alavont Therapeutics — Self-Hosting & Deployment Guide

## How Deployments Work

```
You manually dispatch the protected production workflow
        ↓
GitHub Actions requires approval from the production environment
        ↓
Guard validates the checkout, Compose file, project, database and containers
        ↓
Guarded build, migration and API/platform update
```

Production does not deploy on a push. The workflow requires typing
`I_AUTHORIZE_PRODUCTION_DEPLOYMENT` and approval by the GitHub `production`
environment. Compose changes go through `deploy/safe-compose.mjs`, which pins
the project/file and rejects a checkout, environment, database, or existing
container mismatch. Staging and production Compose files declare distinct
project names: `myorder-staging` and `deploy`.

Staging deployments use a clean worktree descended from the reviewed release
base. The guard verifies both full commit and tree SHA, the registered worktree
location, the Compose project, database, network, volume, ports, and all image
tags. Set `MYORDER_STAGING_ENV_FILE` to the protected staging environment file
path supplied by the host's secret-management configuration; the path and its
contents are not stored in source. The file must be mode `0600`.

```bash
cd /path/from/approved/release-worktree-registration
export DEPLOY_SHA="$(git rev-parse HEAD)"
export DEPLOY_TREE="$(git rev-parse 'HEAD^{tree}')"
node deploy/safe-compose.mjs staging build
node deploy/safe-compose.mjs staging up db
node deploy/safe-compose.mjs staging migrate
node deploy/safe-compose.mjs staging up api platform nginx
```

The wrapper uses only `deploy/docker-compose.staging.yml` and the protected
staging environment file, validates the resolved API and migration database,
and checks that each existing target container belongs to `myorder-staging`.
For the current staging lineage, first create a verified backup/restore
rehearsal with `scripts/release/backup-restore-rehearsal.sh`, then apply the
approved P0 compatibility patch through the staging-only guarded action:

```bash
export MYORDER_STAGING_BACKUP_DIR=/home/serveradmin/release-backups/<verified-staging-backup-directory>
node deploy/safe-compose.mjs staging p0
```

The `p0` action requires the backup evidence to identify the selected staging
database and match the backup checksum. It validates the recognized 49-row
lineage and 0075/0076 effects, requires all P0 objects to be absent, checks the
approved SQL checksum, and verifies the marker/provenance schema and unchanged
Drizzle ledger after applying the patch. Other staging mutations run the
read-only migration validator and require P0 provenance, 0075/0076 schema, and
an explicit WooCommerce external-integration policy. Production renders
`WOOCOMMERCE_EXTERNAL_INTEGRATION_ENABLED=true` so the Lucifer Cruz catalog
sync and Woo webhooks run; per-tenant store URL, credential and webhook-secret
checks still apply. Staging in production-only mode does not require a
Woo store and all server-side Woo requests fail closed. Explicitly enabled
staging retains origin, tenant, webhook-secret, and credential checks.

---

## First-Time VPS Setup

### 1. Clone the repo
```bash
git clone https://github.com/ldshawver/myorder.fun.git /opt/alavont
cd /opt/alavont
```

### 2. Run setup script
```bash
bash deploy/setup.sh
```
Installs Docker and gets a free SSL certificate for `myorder.fun`.

### 3. Create `.env` in the `deploy/` folder

> **Important:** The `.env` file must live in the `deploy/` folder (next to `docker-compose.yml`).
> Docker Compose reads `.env` from the same directory as the compose file, not the repo root.

```bash
cd /opt/alavont/deploy
cp .env.example .env
nano .env
```

Fill in every value (see `.env.example` for descriptions):
- `POSTGRES_PASSWORD` — choose a strong password
- `DATABASE_URL` — `postgresql://alavont:YOUR_PASSWORD@db:5432/alavont`
- `CLERK_SECRET_KEY` + `VITE_CLERK_PUBLISHABLE_KEY` — from clerk.com
- `SESSION_SECRET` — run `openssl rand -base64 48`

### 4. Build and launch
```bash
cd /opt/alavont
export PRODUCTION_DEPLOY_CONFIRMATION=DEPLOY-PRODUCTION
export DEPLOY_SHA="$(git rev-parse HEAD)"
node deploy/safe-compose.mjs production bootstrap --authorize-production
```

Bootstrap only runs against an empty project with no matching containers or
database volume. If the volume exists, use the guarded deployment/recovery
path; bootstrap refuses to proceed.

### 5. Promote your first admin
```bash
# See your user record (sign in to the app first)
docker compose exec db psql -U alavont alavont \
  -c "SELECT id, email, clerk_id, role, created_at FROM users ORDER BY created_at DESC LIMIT 5;"

# Promote by ID
docker compose exec api node scripts/promote-admin.mjs 1
```

---

## GitHub Actions Controlled Production Deploy

Production deploys are started manually from the Actions tab after code is
merged. Configure required reviewers on the GitHub `production` environment,
then enter `I_AUTHORIZE_PRODUCTION_DEPLOYMENT` in the workflow input. Add these
GitHub Actions secrets:

**GitHub → your repo → Settings → Secrets → Actions**

| Secret name | Value |
|---|---|
| `VPS_HOST` | `195.35.11.5` |
| `VPS_USER` | `root` |
| `VPS_SSH_KEY` or `VPS_SECRET_KEY` | the VPS SSH **private** key (see below) |
| `VPS_SSH_PUBLIC_KEY` | optional reference copy of the matching public key; install this in the VPS user's `~/.ssh/authorized_keys` |
| `VPS_PORT` | SSH port for the VPS (defaults to `22`) |

### Generating the SSH deploy key (run on VPS)

The first-time setup script now creates the deploy key and installs its public
key for root SSH automatically:

```bash
cd /opt/alavont
bash deploy/setup.sh
```

If you need to repair the key manually, run:

```bash
mkdir -p /root/.ssh
chmod 700 /root/.ssh
ssh-keygen -t ed25519 -C "github-deploy" -f /root/.ssh/github_deploy -N "" || true
touch /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
grep -qxF "$(cat /root/.ssh/github_deploy.pub)" /root/.ssh/authorized_keys || \
  cat /root/.ssh/github_deploy.pub >> /root/.ssh/authorized_keys
```

Then update GitHub Actions secrets for the target VPS:

```bash
# VPS_USER should normally be root for this deploy path.
# Copy this PRIVATE key exactly into GitHub secret VPS_SSH_KEY:
cat /root/.ssh/github_deploy
```

The deploy workflow performs a `BatchMode=yes` SSH preflight before `rsync`; if
that check fails, update `VPS_HOST`, `VPS_USER`, `VPS_PORT`, or the private key
secret (`VPS_SSH_KEY`/`VPS_SECRET_KEY`) and re-run the workflow. SSH access by
itself does not authorize a production deployment.

---

## Updating the App (manual)

```bash
cd /opt/alavont
git fetch --all
git reset --hard origin/main

export PRODUCTION_DEPLOY_CONFIRMATION=DEPLOY-PRODUCTION
export DEPLOY_CHANGE_ID="<approved change identifier>"
bash deploy/redeploy.sh
```

---

## Useful Commands (all from /opt/alavont/deploy)

| Task | Command |
|---|---|
| View API logs | `docker compose --project-name deploy --env-file .env --file docker-compose.yml logs -f api` |
| View all logs | `docker compose --project-name deploy --env-file .env --file docker-compose.yml logs -f` |
| Database shell | `docker compose --project-name deploy --env-file .env --file docker-compose.yml exec db psql -U alavont alavont` |
| List tables | `docker compose --project-name deploy --env-file .env --file docker-compose.yml exec db psql -U alavont alavont -c "\dt"` |
| Promote admin | `docker compose --project-name deploy --env-file .env --file docker-compose.yml exec api node scripts/promote-admin.mjs <id>` |

---

## PM2 Bare-Metal Setup (alternative to Docker Compose)

If you are running the API directly under PM2 (without Docker) at `/root/alavont`:

### Prerequisites
```bash
# Node 20+, pnpm, pm2
node -v          # must be 20.6+ for --env-file support
npm install -g pnpm pm2
```

### First-time setup
```bash
cd /root/alavont
cp deploy/.env.example .env
nano .env        # fill in DATABASE_URL, CLERK_SECRET_KEY, etc.

# Install dependencies, push DB schema, and build everything
bash deploy/build.sh

# Start via PM2
pm2 start deploy/ecosystem.config.cjs
pm2 save         # auto-restart on reboot
pm2 startup      # install pm2 system service
```

### Deploy after a git pull
```bash
cd /root/alavont
git pull

# Rebuild (also pushes DB schema automatically)
bash deploy/build.sh

# Reload without downtime
pm2 reload alavont-api
```

### Nginx config (bare-metal)
The `deploy/nginx.conf` file is ready to use. Copy it to nginx:
```bash
sudo cp /root/alavont/deploy/nginx.conf /etc/nginx/sites-available/myorder.fun
sudo ln -sf /etc/nginx/sites-available/myorder.fun /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

### Useful PM2 commands
```bash
pm2 status                    # see all processes
pm2 logs alavont-api          # tail logs
pm2 logs alavont-api --lines 100  # last 100 log lines
pm2 reload alavont-api        # zero-downtime restart
pm2 restart alavont-api       # full restart
pm2 delete alavont-api        # remove process (then re-add with pm2 start)
```

---

## Troubleshooting

| Error | Fix |
|---|---|
| `relation "users" does not exist` | Run `bash deploy/build.sh` (includes schema push) |
| `Cannot find package 'bcrypt'` | Old stale build — run `bash deploy/build.sh` to rebuild from latest code |
| `DATABASE_URL must be set` | `.env` file missing or not loaded — ensure `.env` exists at `/root/alavont/.env` and run `bash deploy/build.sh` |
| `GET /` or `GET /login` returns 404 | Frontend not built or nginx root path wrong — run `bash deploy/build.sh`, then reload nginx with `deploy/nginx.conf` |
| `Cannot find module '/app/scripts/...'` | Rebuild: `docker compose build api && docker compose up -d api` |
| Nginx won't start | Check `deploy/nginx/ssl/` has `fullchain.pem` + `privkey.pem` |
| GitHub Actions fails to connect | Verify `VPS_PORT`, `VPS_HOST`, the private key secret (`VPS_SSH_KEY` or `VPS_SECRET_KEY`), and that the matching public key is in the target VPS user's `~/.ssh/authorized_keys`. GitHub repository Deploy Keys do not grant SSH access to the VPS. |

---

## HTTPS / Let's Encrypt SSL

**This is already fully set up in the codebase.** The nginx container handles:
- Automatic HTTP → HTTPS redirect (port 80 → 443)
- TLS with your Let's Encrypt certificate
- HSTS and security headers

### Getting the certificate (one-time, run on the VPS)

The `setup.sh` script does this automatically. If you need to do it manually:

```bash
# Make sure nothing is running on port 80 first
cd /opt/alavont/deploy && docker compose stop nginx

# Get the cert
certbot certonly --standalone -d myorder.fun -d www.myorder.fun \
  --non-interactive --agree-tos --register-unsafely-without-email

# Copy certs into the nginx ssl folder
mkdir -p /opt/alavont/deploy/nginx/ssl
cp /etc/letsencrypt/live/myorder.fun/fullchain.pem /opt/alavont/deploy/nginx/ssl/
cp /etc/letsencrypt/live/myorder.fun/privkey.pem   /opt/alavont/deploy/nginx/ssl/
chmod 600 /opt/alavont/deploy/nginx/ssl/privkey.pem

# Restart nginx
cd /opt/alavont/deploy && docker compose start nginx
```

### Certificate auto-renewal

`setup.sh` installs a monthly cron job that calls `deploy/renew-cert.sh`, which:
1. Stops nginx (~5 second downtime)
2. Runs `certbot renew`
3. Copies new certs to `deploy/nginx/ssl/`
4. Restarts nginx

To renew manually at any time:
```bash
bash /opt/alavont/deploy/renew-cert.sh
```

---

## Firewall
```bash
ufw allow 22/tcp
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
```

## Backup Database
```bash
cd /opt/alavont/deploy
docker compose exec db pg_dump -U alavont alavont > ../backup_$(date +%Y%m%d).sql
```
