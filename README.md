# Boardgame Nam Bún

A web app for **Boardgame Nam Bún**, a Vietnamese board game shop. It has three parts:

- A **pixel-art storefront** where customers browse the shop's catalog.
- An **admin dashboard** where staff manage inventory, sales, and settings.
- An **AI rulebook translator** that turns English rulebook PDFs into Vietnamese. The translated PDF keeps the original layout, colors, and artwork.

The frontend is built with React + Vite + Tailwind. The backend is FastAPI with SQLite, and one Python process serves both.

---

## Features

### 🏰 Storefront (`/`)
- **16-bit RPG look:** an animated pixel-art hero scene with a play/pause toggle. Animation is paused automatically for users who prefer reduced motion.
- **Background music:** a speaker toggle in the top-right corner of the hero banner. Each visit picks one of three chiptune tracks at random. Music is off by default, plays at a soft volume, and starts only when the visitor turns it on.
- **Game catalog:** search by name, plus filters for player count, price range, and in-stock only. Sorting is also available.
- **Game details:** a modal for each game, and a "selected games" drawer that is saved in the browser.
- **Contact:** shop name, tagline, Facebook page, and a Messenger link, all set from the admin panel.
- **Featured games:** a showcase section that admins curate.

### 📖 Rulebook Library & Translator (`/rules`)
- **Upload and translate:** upload an English rulebook PDF (up to **30 MB**) and get a Vietnamese PDF back, with live progress page by page.
- **Fair-use limit:** each IP address can start **1 new translation per day** (Vietnam time). Re-uploading a PDF that was already translated is served from the library and does not count. Failed translations are refunded, and logged-in admins have no limit.
- **Layout-preserving:** PyMuPDF extracts every text span with its position, font size, RGB color, and bold/italic style. The original text is removed with redaction, so backgrounds, images, and lines stay intact. Vietnamese text is then written back in **Noto Sans** and shrunk automatically when the translation is longer than the English.
- **Board game glossary:** a curated English→Vietnamese glossary in `translator/glossary_vi.json` keeps terms consistent across translations (for example *worker → nhân công*, *deck → chồng bài*). Game titles and protected terms are left untranslated.
- **Searchable library:** every translated rulebook is saved, with its cover image extracted from page 1. Rulebooks can be searched by game or file name, previewed in the browser, and downloaded.
- **Side-by-side preview:** compare the original and the translation on screen.

### 🛠️ Admin Dashboard (`/admin`)
- **Login:** a passcode plus a captcha, rate-limited and locked out after repeated failures. The passcode is only accepted on the login form; every admin API call needs a session token. Sessions expire after 24 hours.
- **Inventory:** add, edit, and delete games, and import stock in bulk. Stock history is kept.
- **Orders:** record customer purchases. Stock is deducted automatically.
- **Stats:** a sales and inventory overview.
- **Rules:** rename translated rulebooks, change their status, or delete them.
- **Showcase:** choose which games are featured on the storefront.
- **Settings:** shop info, the default AI translation provider, its API key and model, and the BoardGameGeek API token.
- **BoardGameGeek lookup:** search BGG and pull game details into the catalog.

### 🤖 Translation Providers

| Provider | Default model | Notes |
|---|---|---|
| Google Gemini | `gemini-4-hydrogen` | Recommended |
| OpenAI | `gpt-6.2-sol` | Set `gpt-6.2-astra` in Settings for higher quality |
| Anthropic Claude | `claude-sonnet-5-5` | Uses the board game glossary |

The provider, API key, and model are configured once in **Admin → Settings**. Customers never need an API key. To use a different model, enter its name in the *Model* field.

---

## Tech Stack

- **Backend:** Python 3, FastAPI, Uvicorn, SQLite, PyMuPDF, httpx
- **Frontend:** React, TypeScript, Vite, Tailwind CSS
- **Tests:** pytest

## Project Structure

```
app.py                  FastAPI app: page routes, translation jobs, static assets
database.py             SQLite schema & helpers (data/nambun.db)
routers/
  inventory.py          Admin auth, settings, games, stock imports, orders, stats
  rules.py              Translated rulebook library (search, preview, cover, download)
  bgg.py                BoardGameGeek search & lookup
translator/
  pdf_processor.py      Layout-preserving PDF text replacement
  providers.py          Gemini / OpenAI / Claude translation providers
  glossary.py           Glossary loading & term protection
  glossary_vi.json      Curated EN→VI board game glossary
  cover.py              Cover image extraction from page 1
frontend/               React app (HomePage, RulesPage, AdminPage)
  public/audio/         Background music tracks
tests/                  pytest suite
```

---

## Getting Started

Requirements: **Python 3.10+** and **Node.js 22.12+**.

```bash
# 1. Create and activate a virtual environment
python3 -m venv .venv
source .venv/bin/activate

# 2. Install Python dependencies
pip install -r requirements.txt

# 3. Build the React frontend
npm --prefix frontend ci
npm --prefix frontend run build

# 4. Run the app (UI + API on the same port)
python app.py
```

Then open **http://localhost:4176**.

After changing frontend code, run `npm --prefix frontend run build` again.

### Environment Variables (optional)

| Variable | Purpose |
|---|---|
| `ADMIN_PASSCODE` | Admin login passcode. **Set this in production.** The built-in default is not secure. |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` | Fallback API keys, used when no key is saved in Admin → Settings |
| `TRANSLATION_PROVIDER` / `TRANSLATION_MODEL` | Fallback provider and model |
| `BGG_API_TOKEN` | BoardGameGeek XML API2 bearer token. Get one free at [boardgamegeek.com/applications](https://boardgamegeek.com/applications). |
| `TRUSTED_PROXIES` | Reverse proxies whose `X-Real-IP` / `X-Forwarded-For` headers are trusted (default `127.0.0.1,::1`) |
| `APP_HOST` / `APP_PORT` / `APP_RELOAD` | Settings for `python app.py` (defaults `127.0.0.1`, `4176`, `1`) |

Copy `.env.example` to `.env` and fill it in. The app loads `.env` automatically. Settings saved in the admin panel take priority over environment variables.

## Deploying to a VPS

Sample configs are in `deploy/`:

- `deploy/nambun.service`: a systemd unit. It runs Uvicorn on `127.0.0.1:4176` as a non-root user, with auto-reload off.
- `deploy/nginx.conf`: an Nginx reverse proxy with a 31 MB body limit, rate limits on translation and login, and security headers.

Checklist:

1. Create a dedicated user and put the project in `/opt/nambun`. Install the Python dependencies and build the frontend.
2. Create `.env` from `.env.example` with a **long random `ADMIN_PASSCODE`**, then `chmod 600 .env`.
3. Install the systemd unit and the Nginx site, then enable HTTPS with `certbot --nginx`.
4. Firewall: allow only SSH, HTTP, and HTTPS (`ufw allow OpenSSH && ufw allow 'Nginx Full' && ufw enable`).
5. SSH: use key-only login and turn off root password login. Installing `fail2ban` is a good idea.
6. Set spending limits on your Gemini, OpenAI, and Anthropic accounts.
7. Back up `data/` (the SQLite database) and `outputs/` (the translated PDFs) regularly.

### Syncing data between your machine and the VPS

`scripts/sync_data.py` runs on your own machine and syncs the database, cover images, and rulebook PDFs with the VPS over SSH. Put the `NAMBUN_VPS_*` settings from `.env.example` in your local `.env` first.

```bash
python scripts/sync_data.py --dry-run   # preview only, writes nothing
python scripts/sync_data.py             # two-way merge, asks before writing
python scripts/sync_data.py pull        # VPS overwrites local
python scripts/sync_data.py push        # local overwrites VPS
```

The two-way merge keeps changes from both sides. Orders and stock imports from both are all kept, stock adds up both sides' sales and imports, and a field edited on both sides takes the newer edit. A row deleted on one side is only deleted if the other side did not change it. Files are only ever added, never overwritten or deleted. Both databases are backed up to `data/backups/` (locally and on the VPS) before anything is written, and the VPS app is stopped only while its database file is swapped. The merged result is saved as `data/sync/base.db`, which the next merge uses to tell what each side changed since.

## Running Tests

```bash
pytest -v
```

## Credits

- Background music: **xDeviruchi**, *16-bit Fantasy & Adventure*.
- Font: **Noto Sans** for the Vietnamese text in translated PDFs.
