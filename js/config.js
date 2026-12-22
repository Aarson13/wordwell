// Wordwell configuration.
// Sync stores saved games in data.json inside a PRIVATE GitHub repository.
// Keep player data out of a public repository: Wordwell refuses to sync to one.
// You can change the private data repository from the app's Settings panel too.
window.WW_CONFIG = {
  repo: {
    owner: "Aarson13",
    name: "wordwell-data",
    branch: "main",
    path: "data.json",
  },
  apiBase: "https://api.github.com",
  version: "1.2.0",
};
