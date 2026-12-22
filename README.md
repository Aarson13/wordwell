# Wordwell

**Endless Wordle for 3, 4 and 5 letter words — solo, duel or online battle.**

Wordwell is a small browser word game with no build step and no dependencies. Guess as many words as you like — there is no daily limit — and keep every game, streak and guess in one tiny JSON file inside this repository. Play alone, pass the device to a friend for a duel, or start an online battle for up to 10 players with a 5-character room code.

Live app: **https://wordwell-t5o817-preview.freebuff.site/**

## What it does

- **Endless play in three modes.** Switch between 3, 4 and 5 letter words at any time; switching mid-game asks before starting a fresh round.
- **Solo, Duel and Battle.** Play alone, take turns with a friend on one device, run an online duel over GitHub sync, or host an online battle for up to 10 players. The fastest solvers score the most points.
- **Word meanings.** Each finished word shows its meaning after the round.
- **Classic wordle rules.** Six tries per word, green / amber / grey feedback, an on-screen keyboard and full physical-keyboard support (letters, Enter, Backspace).
- **Stats that follow you.** Games played, win rate, current and best streak, average guesses and guess distribution — overall and per word length.
- **History.** Every finished word with its guesses, result and timestamp.
- **One-click sharing.** Copy a spoiler-free emoji grid of your finished round.
- **Themes.** Auto (follows your system), Dark and Light. Motion-driven tile flips, shakes, win bounce and a small confetti burst, all respecting `prefers-reduced-motion`.
- **Single-file sync.** Every entry (and every app open) pulls `data.json`, merges it with what is on this device, then pushes the result back to GitHub.

## How sync works

All synced data lives in [`data.json`](./data.json) at the root of this repository:

```json
{
  "app": "wordwell",
  "version": 1,
  "updatedAt": "2026-01-01T00:00:00.000Z",
  "settings": { "length": 4, "updatedAt": "2026-01-01T00:00:00.000Z" },
  "current": { "id": "g_…", "length": 4, "answer": "crane", "guesses": ["slate"], "status": "playing", "startedAt": "…", "updatedAt": "…" },
  "history": [
    { "id": "g_…", "length": 4, "answer": "crane", "guesses": ["slate", "crane"], "won": true, "startedAt": "…", "endedAt": "…" }
  ]
}
```

- **Pull → merge → push** runs after every guess, when a game ends, when a new game starts, when the app opens, when the tab becomes visible again, and when you press **Sync now**.
- **Merge is a union.** History entries are combined by id (the newest copy wins), finished games are folded into history, settings come from whichever device changed them last, and the in-progress game comes from whichever device touched it most recently. Merging is commutative and idempotent, so devices can sync in any order.
- **Conflicts are handled.** If `data.json` changed on GitHub between the pull and the push, Wordwell pulls again, re-merges and retries.
- **Offline-friendly.** Your progress is always saved locally first. If the network or GitHub is unavailable, the app shows the sync state and retries automatically.
- The file is capped at the 1,500 most recent finished games, so it never grows without bound.
- Theme choice and the access token stay on each device in `localStorage` and are never written to the repository.

## Connect GitHub sync

Wordwell ships configured for `Aarson13/wordwell`, but you can point it at any repository you own.

1. Open the app and click the sync chip in the header (or **Settings**).
2. Create a **fine-grained personal access token**: <https://github.com/settings/personal-access-tokens/new>
   - **Repository access:** Only select repositories → your Wordwell repo.
   - **Permissions:** Repository permissions → **Contents: Read and write**.
3. Paste the token and press **Connect & sync**.

The token is stored only in this browser's `localStorage` and is sent only to `api.github.com`. **Disconnect this device** removes it. To sync another device, paste a token there too — or the same one.

> **Privacy note:** this repository is public so GitHub Pages can serve the app for free, which means `data.json` is public too. It contains only your Wordwell progress (words, guesses, timestamps). The access token is never committed or included in `data.json`.

## Run locally

No build step, no dependencies. Open `index.html` directly, or serve the folder:

```powershell
python -m http.server 8123
# then visit http://localhost:8123/
```

## Project layout

```
index.html        markup, inline theme bootstrap, script tags
css/styles.css    theme variables, layout, animations, responsive rules
js/config.js      default repository + API base + version
js/words.js       curated answers and accepted-guess lists (3, 4, 5 letters)
js/store.js       state shape, sanitising, merge, stats, localStorage
js/game.js        scoring, guess validation, answer picking
js/sync.js        GitHub Contents API pull / merge / push, retries, conflicts
js/ui.js          rendering, keyboard, board animations, modals, confetti
js/app.js         game flow, input, theme, settings, boot
data.json         the single synced data file
```

All scripts are plain browser scripts sharing a `window.WW` namespace, so the app works from `file://` as well as GitHub Pages.

## Word data

Answers are curated common words with names, surnames, countries, profanity and unwanted plurals filtered out, then topped up by hand for the 3-letter list. Accepted guesses use a broad dictionary so reasonable words are not rejected. Built offline from open word-frequency and English word-list data (`wordfreq`, `words_alpha`, `wordle5`).

| Length | Answers | Accepted guesses |
| ------ | ------: | ---------------: |
| 3 letters | 399 | 8,154 |
| 4 letters | 504 | 14,549 |
| 5 letters | 609 | 28,770 |
| **Total** | **1,512** | **51,473** |

Every answer is included in its accepted-guess list.

## Credits

Created by **Aaradhya**.
