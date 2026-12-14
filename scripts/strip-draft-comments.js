#!/usr/bin/env node

/**
 * Draft Comment Stripper
 *
 * Removes HTML comments (<!-- ... -->) from published posts. Drafts carry
 * working notes as comments (status, review reminders, section markers); they
 * don't render, but they ship in the page source and the RSS feed.
 *
 * Kept on purpose:
 *   - Series placeholders: <!-- NEXT_PART: x.md --> and <!-- END_NEXT_PART -->.
 *     update-series-links.js needs them until the next part publishes.
 *   - Anything inside fenced code blocks or inline code, where `<!--` is
 *     content, not a comment.
 *
 * Sweeps every published post, so it also catches posts published by hand.
 *
 * Usage:
 *   node scripts/strip-draft-comments.js
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const POSTS_DIR = path.join(__dirname, '..', 'src', 'content', 'posts');

const SERIES_MARKER = /^<!-- (NEXT_PART: \S+|END_NEXT_PART) -->$/;

// Code that must not be touched: fenced blocks (``` or ~~~, closed or running
// to the end of the file) and inline code spans.
const CODE = /^(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^\1[^\n]*$|(?![\s\S]))|`[^`\n]+`/gm;

function stripProse(prose) {
  return prose
    // A comment alone on its line(s): drop the lines with it.
    .replace(/^[ \t]*<!--[\s\S]*?-->[ \t]*(\n|$)/gm, (comment) =>
      SERIES_MARKER.test(comment.trim()) ? comment : '')
    // A comment inside a line: drop it and the space before it.
    .replace(/[ \t]*<!--[\s\S]*?-->/g, (comment) =>
      SERIES_MARKER.test(comment.trim()) ? comment : '');
}

export function stripDraftComments(content) {
  let result = '';
  let last = 0;
  for (const match of content.matchAll(CODE)) {
    result += stripProse(content.slice(last, match.index)) + match[0];
    last = match.index + match[0].length;
  }
  result += stripProse(content.slice(last));

  // Nothing removed: leave the file byte-for-byte alone.
  if (result === content) {
    return content;
  }

  // Removed comments leave stacked blank lines; collapse them outside code.
  let collapsed = '';
  last = 0;
  for (const match of result.matchAll(CODE)) {
    collapsed += result.slice(last, match.index).replace(/\n{3,}/g, '\n\n') + match[0];
    last = match.index + match[0].length;
  }
  return collapsed + result.slice(last).replace(/\n{3,}/g, '\n\n');
}

export function stripPostsDir(dir = POSTS_DIR) {
  const updated = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.md'))) {
    const filePath = path.join(dir, file);
    const content = fs.readFileSync(filePath, 'utf8');
    const stripped = stripDraftComments(content);
    if (stripped !== content) {
      fs.writeFileSync(filePath, stripped);
      updated.push(file);
      console.log(`🧹 Removed draft comments from: ${file}`);
    }
  }
  return updated;
}

// Run directly: no args sweeps published posts; file args strip just those.
if (process.argv[1] === __filename) {
  const files = process.argv.slice(2);
  if (files.length > 0) {
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const stripped = stripDraftComments(content);
      if (stripped !== content) {
        fs.writeFileSync(file, stripped);
        console.log(`🧹 Removed draft comments from: ${file}`);
      }
    }
  } else {
    const updated = stripPostsDir();
    console.log(updated.length > 0
      ? `✅ Removed draft comments from ${updated.length} post(s)`
      : 'No draft comments to remove');
  }
}
