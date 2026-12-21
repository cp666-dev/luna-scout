import { sdk } from './sdk.js';
import { readFileSync, writeFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

mkdirSync('dist', { recursive: true });
const temp = mkdtempSync('dist/stage-');
const stage = join(temp, 'Scout');
mkdirSync(stage);
try {
  const files = ['manifest.json', 'icon.png', 'index.html', 'style.css', 'catalogue.js',
    'logic.js', 'rules.js', 'suggest.js', 'main.js'];
  if (existsSync('app/screenshot.png')) files.push('screenshot.png');
  for (const file of files) copyFileSync(join('app', file), join(stage, file));
  const rows = JSON.parse(readFileSync('catalogue.json', 'utf8'));
  writeFileSync(join(stage, 'snapshot.js'), 'globalThis.ScoutSnapshot = ' + JSON.stringify(rows) + ';');
  mkdirSync(join(stage, 'vendor'));
  for (const file of ['LICENSE', 'NOTICE', 'SUPPLEMENTAL-TERMS.md', 'dist/luna.global.js']) {
    copyFileSync(join(sdk, file), join(stage, 'vendor', file.split('/').pop()));
  }
  execFileSync(process.execPath, [join(sdk, 'dist/cli.js'), 'pack', stage,
    '--out', resolve('dist/Scout.lunaaddon')], {stdio:'inherit'});
} finally {
  rmSync(temp, { recursive: true, force: true });
}
