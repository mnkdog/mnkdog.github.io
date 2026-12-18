# monkeydog.uk

A simple blog built by GitHub Pages (Jekyll) from Markdown files.

**New post:** add a file to `_posts/` named `YYYY-MM-DD-title.md` (or run `./new-post.sh "Title" tag1,tag2`), then commit and push. GitHub rebuilds the site in a minute or two.

Each post starts with:

```
---
title: "My post title"
date: 2026-12-18 09:00:00 +0000
tags: [thinking]
---
```

**Preview locally:** `bundle install && bundle exec jekyll serve`, then open http://localhost:4000.

## Journal app (`/journal/`)

A private journal that runs in the browser at `/journal/`. The page holds no entries: it reads and writes them, with your own GitHub key, in a separate **private** repository (`entries/YYYY/YYYY-MM-DD.md` plus `tracker.json`). Entries you choose to publish are copied into this repository's `_posts/`.

Setup, once per device:
1. Create a private repository, e.g. `mnkdog/journal`.
2. Create a fine-grained personal access token with **Contents: Read and write** on the journal and blog repositories only.
3. Optional: an Anthropic API key, for "Find actions" and "Tidy with Claude".
4. Open `/journal/`, enter these in Settings, then add the page to your home screen.

"This device only" mode keeps everything in the browser, for trying it out; Settings can later copy it to GitHub.
