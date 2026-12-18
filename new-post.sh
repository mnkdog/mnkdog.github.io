#!/bin/bash
# Usage: ./new-post.sh "My post title" [tag1,tag2]
# Creates a dated Markdown file in _posts/. Write it, commit, push: GitHub builds the site.
title="$1"; tags="${2:-}"
[ -z "$title" ] && { echo 'Usage: ./new-post.sh "Title" [tag1,tag2]'; exit 1; }
slug=$(echo "$title" | tr '[:upper:]' '[:lower:]' | sed -e 's/[^a-z0-9 ]//g' -e 's/ \+/-/g' -e 's/^-//;s/-$//')
file="_posts/$(date +%F)-$slug.md"
printf -- '---\ntitle: "%s"\ndate: %s\ntags: [%s]\n---\n\nStart writing here.\n' "$title" "$(date '+%F %T %z')" "$tags" > "$file"
echo "Created $file"
