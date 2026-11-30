# Render to Docker MySQL over a private Tailscale network

MySQL and Tailscale run as Docker containers on your Windows PC. MySQL shares the Tailscale container's network namespace, and Compose publishes no MySQL port on the PC. Render joins the same tailnet and reaches MySQL through its SOCKS5 proxy.

The database endpoint is a private Tailscale IP or MagicDNS hostname, not a public HTTPS URL. Devices outside the tailnet cannot reach it. Do not enable Tailscale Funnel for MySQL.

This avoids an Oracle account and VPS charge, but your PC becomes the database host. It must stay powered on, awake, online, and running Docker Desktop. Render cannot reach MySQL while the PC is asleep, off, or disconnected. For an always-available production database, an always-on server or managed database is still needed.

## 1. Set up Tailscale

Create a Tailscale account and a tailnet. The Tailscale Personal plan is free for personal, non-commercial use; see [Tailscale plans](https://tailscale.com/pricing). In the Tailscale admin console, add the tags and grant only the Render app tag access to the database tag on TCP 3306. Merge these rules into the existing policy and preserve unrelated rules:

```json
{
  "tagOwners": {
    "tag:logsystem-db": ["autogroup:admin"],
    "tag:logsystem-app": ["autogroup:admin"]
  },
  "grants": [
    {
      "src": ["tag:logsystem-app"],
      "dst": ["tag:logsystem-db"],
      "ip": ["tcp:3306"]
    }
  ]
}
```

Create a reusable, non-ephemeral auth key tagged tag:logsystem-db for the fixed Docker Tailscale container. Create a tagged, ephemeral key for Render with tag:logsystem-app. Keep both keys private; do not commit them or paste them into chat.

## 2. Start the Docker services

Docker Desktop must use Linux containers and expose /dev/net/tun to containers. The Tailscale sidecar uses kernel networking, which requires the TUN device and network capabilities. If Docker Desktop cannot provide /dev/net/tun, this sidecar configuration will not start; use the Windows Tailscale app with the loopback TCP forwarding alternative instead.

Copy ops/local-docker/.env.example to ops/local-docker/.env. Replace the Tailscale key and both MySQL password placeholders. Use different strong passwords. The .env file is ignored by Git.

From the repository directory, copy the example secrets file and edit it, then start the containers:

```powershell
Copy-Item ops/local-docker/.env.example ops/local-docker/.env
notepad ops/local-docker/.env
Set-Location ops/local-docker
docker compose up -d
docker compose logs tailscale
docker compose exec tailscale tailscale ip -4
docker compose ps
```

The tailscale ip command prints the DB container's Tailscale IP. Use that IP as DB_HOST in Render. You can also use its MagicDNS name if name resolution works through the Render SOCKS5 connection. Check the logs to confirm the node joined successfully and has tag:logsystem-db.

The Compose file gives Tailscale and MySQL a shared network namespace, stores their state in Docker volumes, and publishes no host port. The mysql-data volume persists the database across container restarts. The Tailscale state volume preserves the device identity.

## 3. Configure Render

Set these environment variables in the Render service. Keep RUN_MIGRATIONS_ON_START=false for the first connection check.

| Variable | Value |
| --- | --- |
| TS_AUTHKEY | Tagged, ephemeral auth key for tag:logsystem-app |
| DB_HOST | Tailscale IPv4 address printed by the command above |
| DB_PORT | 3306 |
| DB_USER | logsystem_app |
| DB_PASSWORD | The MySQL app password from .env |
| DB_NAME | logsystem |
| DB_SSL | false |
| RUN_MIGRATIONS_ON_START | false until the first connection succeeds |

The Render image installs the pinned Tailscale CLI and starts it in userspace mode with a local SOCKS5 proxy. config/database.js creates a new SOCKS5 stream for each MySQL connection. Tailscale encrypts traffic between the tailnet devices, so MySQL TLS is disabled for this route.

## 4. Verify, then run migrations

Deploy with migrations disabled. From a shell in the running Render service, run node scripts/test-socks-db.js. It uses the SOCKS5 proxy started by the Render entrypoint and should report that the MySQL connection succeeded. Also confirm the Render logs show Tailscale online and a database connection using transport: tailscale-socks5. Only then set RUN_MIGRATIONS_ON_START=true and redeploy. Review the migration logs, then run the project's npm run create-default-users setup flow with strong admin and user passwords.

The named Docker volume protects against container replacement, not PC loss. Keep backups outside this PC.

## References

- [Tailscale Personal plan](https://tailscale.com/pricing)
- [Tailscale Docker configuration](https://tailscale.com/docs/features/containers/docker/docker-params)
- [Tailscale userspace networking](https://tailscale.com/docs/concepts/userspace-networking)
- [Tailscale grants](https://tailscale.com/docs/features/access-control/grants)
