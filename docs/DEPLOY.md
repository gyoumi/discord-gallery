# Deploying

Production is one container running the [Dockerfile](../Dockerfile): it applies pending migrations, then starts the bot (and its built-in HTTP server for `/batch-upload` when `PUBLIC_URL` is configured). The database is Supabase, so the bot can move between hosts without moving data.

Only one copy of the bot may run per Discord token. Two copies both answer every interaction, and one of them fails. Stop the local bot before production goes live, and stop the old host before starting a new one.

## Settings

| Secret | Where | Value |
| --- | --- | --- |
| `DISCORD_TOKEN` | Fly app secrets | The bot token (Developer Portal → your application → Bot) |
| `DATABASE_URL` | Fly app secrets | Supabase session pooler string, ending in `?sslmode=require` |
| `FLY_API_TOKEN` | GitHub repo → Settings → Secrets and variables → Actions | A Fly deploy token for the app |
| `DISCORD_TOKEN` | GitHub repo → Settings → Secrets and variables → Actions | The production bot token again, so each deploy registers its slash commands |

`DEV_GUILD_ID` is for local development only; leave it unset in production. For local `/batch-upload` testing, set `PUBLIC_URL=http://localhost:8080` in `.env` (in production, `fly.toml` sets `PUBLIC_URL = "https://photogallery-bot.fly.dev"`).

## Supabase

1. Create a project at [supabase.com/dashboard](https://supabase.com/dashboard): Free plan, region East US (North Virginia), next to the Fly machine in `iad`. Generate the database password and keep it in a password manager. Turn off **Data API**: the bot's tables have no row level security, and the Data API would expose them over REST.
2. If the project was created with the Data API on, turn it off in Project Settings → Data API.
3. Click **Connect** at the top of the project, choose **Session pooler**, and copy the URI. Replace `[YOUR-PASSWORD]` with the database password and add `?sslmode=require` to the end. This is `DATABASE_URL`.

The direct connection string is IPv6-only on the Free plan; the session pooler works over IPv4 and supports prepared statements. Free projects pause after a week without activity; restore them from the dashboard.

## Fly.io

[fly.toml](../fly.toml) runs one `shared-cpu-1x` machine with 512 MB in `iad` (Ashburn, Virginia), exposing port 8080 via `[http_service]` (`force_https = true`, `auto_stop_machines = "off"`, `min_machines_running = 1`) and `PUBLIC_URL = "https://photogallery-bot.fly.dev"` for `/batch-upload`. Keeping `auto_stop_machines = "off"` ensures the Discord gateway bot stays always-on. [The deploy workflow](../.github/workflows/fly-deploy.yml) deploys on every push to `main`, building the image on Fly's builders, and can also be run by hand from the Actions tab.

One-time setup:

1. Install flyctl (`brew install flyctl`) and sign in with `fly auth login`.
2. Create the app: `fly apps create photogallery-bot`. App names are global across Fly; `app` in [fly.toml](../fly.toml) must match.
3. Add the deploy token to GitHub without displaying it:

   ```sh
   fly tokens create deploy -a photogallery-bot -x 999999h | gh secret set FLY_API_TOKEN -R gyoumi/discord-gallery
   ```

4. Add the app secrets in the Fly dashboard: the app → **Secrets** → add `DISCORD_TOKEN` and `DATABASE_URL`.
5. Stop the local bot, then deploy by merging to `main` or running the workflow by hand. `fly logs -a photogallery-bot` should show `Migrations up to date`, then `Logged in as PhotoGallery#7500`, and `fly status -a photogallery-bot` should list exactly one machine.

## A machine at home

Any always-on machine with Docker works. Put `DISCORD_TOKEN` and `DATABASE_URL` in a `.env` file next to the repo, stop the Fly machine (`fly scale count 0 -a photogallery-bot`) and disable the deploy workflow, then:

```sh
docker build -t discord-gallery .
docker run -d --name discord-gallery --restart unless-stopped --env-file .env discord-gallery
```

To update: `git pull`, rebuild, then `docker stop discord-gallery && docker rm discord-gallery` and run it again. `docker stop` sends SIGTERM so the bot shuts down cleanly; `docker rm -f` would kill it outright. Without the deploy workflow, register commands yourself after a command change: `docker run --rm --env-file .env discord-gallery node --import tsx src/register.ts`.

## Slash commands

Production commands are registered by the deploy workflow after every deploy, so a merged command change goes live with the code. Registering replaces the whole command list and only talks to the Discord API.

Locally, `npm run register` registers commands for whichever bot's token is in `.env`, which is the development bot. It needs `DATABASE_URL` set to any valid URL (the command handlers create the database client on import, but registering never connects). With `DEV_GUILD_ID` set it updates only that server's commands; empty, it registers globally and the output says `globally`.
