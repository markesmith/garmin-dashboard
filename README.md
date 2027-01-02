# kilom

**Stripped back running log for metric runners.**

A clean, phone-friendly page that shows only the running numbers that matter, pulled from Garmin Connect.

- **Latest run**: distance, average pace, average HR and a route map
- **This week** (Mon–Sun): total km, with a day-by-day strip
- **Volume**: bar chart with km above each bar and week numbers, by week, month or year, with distance, total time, km per week (months and years), average distance per run, average pace and average HR for the selected period. Tap a bar to see that period's stats and list its runs.
- **Recent runs**: the last 10 days, or the runs from the bar you tapped. Tap a run to show it at the top.
- **Search**: type any mix of run-name words, weekdays (`sat`), months (`feb`), years (`2023`), dates (`31/1/2023` or `31 jan 2023`) and distances (`>20`, `10-15`). Every term must match, e.g. `session sat 2024`. Month, weekday and year words also match run names that contain them.
- **Laps**: split time, pace, average and max HR, and min and max elevation for each lap of the selected run.
- **Graph**: heart rate, pace and elevation over the distance of the run, with lap boundaries. Tap the graph to pin a point (shown on the map too), or drag across it to select a stretch and see its distance, time, pace, HR and climb. Drag a marker dot to move the pin, or either end of a selection to resize it. Avg adds a dashed line at the run average on each graph. Tap a lap in the Laps table to highlight it on the graph and map.
- **Auto Laps**: for runs recorded with auto-lap off, splits the run every 400 m, 0.5 km, 1 km, 1 mile, 2 km or 5 km. Pace, HR and elevation are worked out for each split.
- **Interval filter**: on interval runs the Laps card can show All laps, or just the Work, Rest, Warm-up or Cool-down laps, as Garmin grouped them. The summary row then covers only those laps, and tapping one highlights it on the graph and map.

## Settings

Tap **☰** at the top right to choose:
- **Appearance**: Auto (follows your phone or computer), Light or Dark.
- **Colour**: orange, blue, green, purple, pink or teal for the bars, highlights, buttons and map route.

Settings are saved on each device.

## How it works

A GitHub Action runs every 30 minutes (05:00–22:30 UTC). It logs in to Garmin with a saved token, downloads your runs and publishes the page to GitHub Pages. Your Garmin password is never stored on GitHub.

```
Garmin Connect ──(every 30 min)──▶ GitHub Action ──▶ GitHub Pages ──▶ your phone / desktop
```

To update straight after a run, open the repo's **Actions › Sync Garmin & deploy › Run workflow** (works in the GitHub mobile app too). The **Refresh now** link at the bottom of the dashboard opens that page.

---

## One-time setup (about 10 minutes)

### 1. Create the repo
1. On GitHub, create a new **empty** repository, e.g. `garmin-dashboard`.
2. Upload the contents of this folder to it (keep the folder structure, including `.github/`).

### 2. Get your Garmin token (on your computer)
You need Python 3.12 or newer.

```bash
pip install --upgrade garminconnect curl_cffi
python scripts/get_tokens.py
```

Enter your Garmin email, password and MFA code if asked. The script prints two values.

### 3. Add them as repo secrets
Go to **Settings › Secrets and variables › Actions › New repository secret** and add:

| Name | Value |
|---|---|
| `GARMIN_TOKENS` | the first long value from the script |
| `TOKEN_KEY` | the second value from the script |

### 4. Turn on Pages
Go to **Settings › Pages › Build and deployment › Source** and choose **GitHub Actions**.

### 5. Run it
Go to **Actions › Sync Garmin & deploy › Run workflow**. When it finishes (about 1 minute), your dashboard is at:

```
https://<your-username>.github.io/garmin-dashboard/
```

To install it as an app: on Android Chrome, open **⋮ › Install app**. On iPhone Safari, use **Share › Add to Home Screen**. It then opens full screen with its own icon. If you open it with no signal, it shows the data from your last visit.

---

## Privacy: please read

- On a free GitHub account, **Pages sites are public**. Anyone who has the URL can see the page. It isn't linked anywhere and search engines are asked not to index it, but it isn't password-protected.
- Route maps hide the **first and last 200 m** of every run so your start point (often home) isn't shown. To change that, add a repository *variable* (Settings › Secrets and variables › Actions › **Variables**) called `PRIVACY_TRIM_M`. Use `400` for more hiding or `0` to switch it off.
- Your run data is **not committed** to the repo. It only exists in the published page.
- The Garmin token is stored encrypted (`state/tokens.enc`) and can only be decrypted with your `TOKEN_KEY` secret. That's how the token keeps refreshing itself between runs.

## Renaming runs

Tap the pencil next to a run's name, type the new name and tap **Save**. kilom renames the activity in Garmin Connect too, and the dashboard updates about a minute later.

The first time on each phone or computer, kilom asks for a GitHub access token. This is what lets the page start the rename job, because the page itself can't change anything. To create one:

1. On GitHub, go to **Settings › Developer settings › Personal access tokens › Fine-grained tokens › Generate new token**.
2. **Token name**: `kilom rename`. **Expiration**: whatever you're comfortable with (up to a year; GitHub emails you before it expires).
3. **Repository access**: **Only select repositories** › `garmin-dashboard`.
4. **Permissions › Repository permissions › Actions**: **Read and write**. Leave everything else as it is.
5. **Generate token**, copy it (it starts `github_pat_`) and paste it into kilom when asked.

The token is stored only in that browser on that device. It can start this repo's jobs, and that's all it can do. Use **Forget token** in the rename box to remove it from a device.

## The 30-minute timer

While your history is filling in, kilom keeps its own timer inside GitHub, because GitHub's own schedule is unreliable for new accounts and repos. The **Heartbeat** workflow waits 30 minutes in an environment called `heartbeat`, starts a sync (05:00–22:59 UTC), then queues the next heartbeat. No machine runs while it waits. Each sync also restarts the heartbeat if it has stopped.

**Once every run has its map and laps, the heartbeat stops by itself.** From then on kilom syncs when you open it or switch back to it (if the data is more than 5 minutes old), or when you tap **Updated…**. A daily scheduled sync also runs if GitHub's schedule cooperates, which keeps the Garmin login fresh.

One-time setup: **Settings › Environments › heartbeat › Wait timer › 30 minutes › Save**. Without the timer, the heartbeat stops itself straight away instead of looping.

## How syncing works

Your whole history is downloaded once. After that, each sync re-checks only the last 6 weeks and reuses the rest, so it takes seconds. Once a week it re-downloads everything to pick up older edits or deletions. To force that now, use **Run workflow** and tick **Re-download the whole history**.

Each run's route map and laps are saved once, as a small file in `site/runs/`, and only loaded when you open that run. New runs get theirs straight away. Older runs are backfilled 15 per sync, newest first, so the whole history fills in over a week or so without sending Garmin lots of requests at once. To change the pace, set a repository variable called `BACKFILL_PER_SYNC`.

## Settings (optional repository variables)

| Variable | Default | What it does |
|---|---|---|
| `HISTORY_START` | `2000-01-01` | Ignore activities before this date |
| `PRIVACY_TRIM_M` | `200` | Metres hidden at the start and end of each route |
| `BACKFILL_PER_SYNC` | `15` | How many older runs get their map and laps per sync |

## If it stops updating

Garmin occasionally changes its login. If the Action turns red:

1. Re-run `pip install --upgrade garminconnect curl_cffi` then `python scripts/get_tokens.py` on your computer.
2. Paste the new `GARMIN_TOKENS` value into the secret. You can keep the same `TOKEN_KEY`.
3. Run the workflow again.

If the library itself is broken, check [python-garminconnect issues](https://github.com/cyberjunky/python-garminconnect/issues). These problems are usually fixed within a few days.

## Notes

- Pace is total time ÷ total distance. HR is time-weighted, the same way Garmin does it.
- "This week" runs Monday to Sunday, in the time zone the runs were recorded in.
- Treadmill runs are counted but have no map.
- The data comes from an unofficial Garmin library, so it's for personal use only.
