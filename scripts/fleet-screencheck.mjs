// Runs `fas screencheck --url` on the live apps and reports the UI rules that
// fail (#1002). Read-only: it opens each app's public pages in a browser.
//
//   node scripts/fleet-screencheck.mjs check --out <file.json> [--shard 1/8] [<app>...]
//   node scripts/fleet-screencheck.mjs report <dir> <report.md>
//
// `report` merges the shard files and exits 1 when an app has findings, 2 when
// nothing could be checked.

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const APP_TIMEOUT_MS = 6 * 60 * 1000;

/** The failing UI rules in a screencheck log: `✗ [rule] <selector> message (at …)`. */
export function parseFindings(log) {
  return [...log.matchAll(/^ {2}✗ \[([\w-]+)\] <(.+?)> (.+) \(at (.+)\)$/gm)].map(
    ([, rule, selector, message, at]) => ({
      rule,
      selector,
      message,
      screens: [...new Set(at.split('; ').map((v) => v.match(/^(\/\S*) on /)?.[1] ?? '/'))],
    }),
  );
}

/** Apps of one shard, `1/8` to `8/8`. */
export function shardOf(apps, shard = '1/1') {
  const [n, of] = shard.split('/').map(Number);
  return apps.filter((_, i) => i % of === n - 1);
}

const cell = (text) => text.replaceAll('|', '\\|').replaceAll('<', '&lt;').replaceAll('@', '@​');

export function renderReport(results) {
  const failing = results.filter((r) => r.findings.length > 0);
  const unchecked = results.filter((r) => r.error);
  const rows = failing.flatMap((r) =>
    Object.entries(Object.groupBy(r.findings, (f) => f.rule)).map(([rule, found]) => {
      const screens = [...new Set(found.flatMap((f) => f.screens))].join(' ');
      const more = found.length > 1 ? ` (+${found.length - 1} more)` : '';
      return `| ${r.id} | ${rule} | ${cell(screens)} | ${cell(`${found[0].selector}: ${found[0].message}`)}${more} |`;
    }),
  );
  return [
    `${failing.length} of ${results.length - unchecked.length} live apps checked break a UI rule that fails \`fas screencheck\`. Rules: https://docs.freeappstore.online/ui-rules/`,
    '',
    ...(rows.length
      ? ['| App | Rule | Screens | First finding |', '|---|---|---|---|', ...rows, '']
      : []),
    ...(unchecked.length ? [`Could not check: ${unchecked.map((r) => r.id).join(', ')}.`, ''] : []),
  ].join('\n');
}

function check(app) {
  const cli = join(ROOT, 'packages/cli/dist/index.js');
  // Playwright is resolved from --dir.
  const args = [cli, 'screencheck', '--url', app.appUrl, '--dir', join(ROOT, 'packages/e2e')];
  return new Promise((done) => {
    execFile(
      process.execPath,
      args,
      { timeout: APP_TIMEOUT_MS, maxBuffer: 1 << 26 },
      (_, out, err) => {
        // Findings exit non-zero too; a finished run always prints the coverage.
        const finished = out.includes('Device coverage:');
        const result = { id: app.id, findings: finished ? parseFindings(out) : [] };
        if (!finished)
          result.error = (err || out).trim().split('\n').slice(0, 3).join(' ') || 'timed out';
        done(result);
      },
    );
  });
}

async function main([command, ...args]) {
  if (command === 'report') {
    const [dir, file] = args;
    const results = readdirSync(dir, { recursive: true })
      .filter((name) => name.endsWith('.json'))
      .flatMap((name) => JSON.parse(readFileSync(join(dir, name), 'utf8')))
      .sort((a, b) => a.id.localeCompare(b.id));
    writeFileSync(file, renderReport(results));
    if (results.every((r) => r.error)) return 2;
    return results.some((r) => r.findings.length > 0) ? 1 : 0;
  }
  if (command !== 'check') throw new Error('usage: fleet-screencheck.mjs check|report');
  const option = (name) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args.splice(i, 2)[1];
  };
  const out = option('--out');
  const shard = option('--shard');
  const registry = JSON.parse(readFileSync(join(ROOT, 'sites/storefront/registry.json'), 'utf8'));
  const apps = registry.apps.filter((a) => a.appUrl && (args.length === 0 || args.includes(a.id)));
  const results = [];
  for (const app of shardOf(apps, shard)) {
    const result = await check(app);
    results.push(result);
    console.log(`${app.id}: ${result.error ?? `${result.findings.length} finding(s)`}`);
  }
  writeFileSync(out, JSON.stringify(results));
  return 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exit(await main(process.argv.slice(2)));
