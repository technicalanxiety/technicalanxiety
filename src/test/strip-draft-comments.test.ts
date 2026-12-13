import { describe, test, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { stripDraftComments } from '../../scripts/strip-draft-comments.js';

/**
 * Draft comments are removed at publish time (scripts/strip-draft-comments.js).
 * Series markers and code must survive, and posts without comments must not
 * change at all.
 */
describe('stripDraftComments', () => {
  test('removes whole-line and multi-line comments and collapses blank lines', () => {
    const input = 'Intro.\n\n<!-- STATUS: draft -->\n\n<!--\nnote\n-->\n\nBody.\n';
    expect(stripDraftComments(input)).toBe('Intro.\n\nBody.\n');
  });

  test('removes an inline comment and the space before it', () => {
    expect(stripDraftComments('A sentence. <!-- reviewer note -->\n'))
      .toBe('A sentence.\n');
  });

  test('keeps series NEXT_PART markers', () => {
    const input = [
      '## What\'s Next?',
      '',
      '<!-- NEXT_PART: part-2.md -->',
      '**Coming Next:** Part 2',
      '<!-- END_NEXT_PART -->',
      '',
    ].join('\n');
    expect(stripDraftComments(input)).toBe(input);
  });

  test('leaves comments inside fenced and inline code alone', () => {
    const input = [
      'Use `<!-- like this -->` in HTML.',
      '',
      '```html',
      '<!-- a real HTML comment in an example -->',
      '```',
      '',
      '<!-- draft note -->',
      'After.',
      '',
    ].join('\n');
    expect(stripDraftComments(input)).toBe([
      'Use `<!-- like this -->` in HTML.',
      '',
      '```html',
      '<!-- a real HTML comment in an example -->',
      '```',
      '',
      'After.',
      '',
    ].join('\n'));
  });

  test('does not change any published post', () => {
    const postsDir = path.join(process.cwd(), 'src/content/posts');
    for (const file of fs.readdirSync(postsDir).filter((f) => f.endsWith('.md'))) {
      const content = fs.readFileSync(path.join(postsDir, file), 'utf8');
      expect(stripDraftComments(content), file).toBe(content);
    }
  });
});
