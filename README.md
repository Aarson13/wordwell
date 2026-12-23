# Wordwell

**Endless Wordle for 3, 4 and 5 letter words — solo, duel or online battle.**

Wordwell is a small browser word game with no build step and no dependencies. Guess as many words as you like — there is no daily limit — and keep every game, streak and guess in one tiny JSON file inside a private repository of your own. Play alone, pass the device to a friend for a duel, or start an online battle for up to 10 players with a 5-character room code.

Live app: **https://aarson13.github.io/wordwell/**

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

All synced data lives in `data.json` at the root of a **private** GitHub repository. The default is `Aarson13/wordwell-data`, which is separate from this public code repository. Sync refuses a public repository, so other people cannot read your games. The file looks like this:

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

Wordwell ships configured for the private data repository `Aarson13/wordwell-data`. You can point it at any private repository you own.

1. Make a **private** repository for your saved games, for example `wordwell-data`: <https://github.com/new>. Do not add a README. Wordwell creates `data.json` on the first sync.
2. Create a **fine-grained personal access token**: <https://github.com/settings/personal-access-tokens/new>
   - **Repository access:** Only select repositories → your private data repository.
   - **Permissions:** Repository permissions → **Contents: Read and write**.
3. Open the app and click the sync chip in the header (or **Settings**).
4. Keep the repository as `Aarson13/wordwell-data` (or type your own `owner/name`). Paste the token and press **Connect & sync**.

The token is stored only in this browser's `localStorage` and is sent only to `api.github.com`. **Disconnect this device** removes it. To sync another device, paste a token there too — or the same one. For an online duel, both players must connect to the same private repository, so add the second player as a collaborator on it.

> **Privacy note:** this code repository is public so GitHub Pages can serve the app for free. Player data is never written here: it lives only in your private data repository and in each browser's local storage. Wordwell rejects any public repository at connect time. The access token is kept only in the browser and is never committed or included in `data.json`.

## Run locally

No build step, no dependencies. Open `index.html` directly, or serve the folder:

```powershell
python -m http.server 8123
# then visit http://localhost:8123/
```

## Project layout

```
index.html        markup, inline theme bootstrap, script tags
.nojekyll         tells GitHub Pages to serve files as they are
WORDNET-LICENSE.txt  licence notice for WordNet word meanings
favicon.svg       site icon
css/styles.css    theme variables, layout, animations, responsive rules
js/config.js      default private data repository + API base + version
js/words.js       answer and accepted-guess lists (3, 4, 5 letters)
js/store.js       state shape, sanitising, merge, stats, localStorage
js/game.js        scoring, guess validation, answer picking
js/sync.js        GitHub Contents API pull / merge / push, retries, conflicts
js/ui.js          rendering, keyboard, board animations, modals, confetti
js/app.js         game flow, input, theme, settings, boot
js/defs.js        word meanings (one entry for every answer word)
js/duel.js        duel rules (pass & play and online)
js/battle.js      online battle over a public relay
```

The synced data file `data.json` is not in this repository. It lives in your private data repository.

All scripts are plain browser scripts sharing a `window.WW` namespace, so the app works from `file://` as well as GitHub Pages.

## Word data

Answers mix common words and harder dictionary words. The original set was curated from common words with names, surnames, countries, profanity and unwanted plurals filtered out, then topped up by hand for the 3-letter list. More answers were added from every accepted word that has a free dictionary entry in WordNet 3.0, so rounds can be easy or hard. Rude and sensitive words are still filtered out. Accepted guesses use a broad dictionary so reasonable words are not rejected. Built offline from open word-frequency and English word-list data (`wordfreq`, `words_alpha`, `wordle5`) and WordNet 3.0.

Word meanings come from Wiktionary (via dictionaryapi.dev) for the original words and from WordNet 3.0 for the added words. WordNet is free to use under its licence; see [`WORDNET-LICENSE.txt`](WORDNET-LICENSE.txt).

| Length | Answers | Accepted guesses |
| ------ | ------: | ---------------: |
| 3 letters | 661 | 8,154 |
| 4 letters | 2,239 | 14,549 |
| 5 letters | 3,918 | 28,770 |
| **Total** | **6,818** | **51,473** |

Every answer is included in its accepted-guess list and has a meaning.

## Credits

Created by **Aaradhya**.
