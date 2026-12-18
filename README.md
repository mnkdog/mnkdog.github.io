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
