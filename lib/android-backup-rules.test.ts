import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The Android app keeps its data on the phone: no cloud backup, no device-to-device transfer.
 *
 * The WebView data (`app_webview`: IndexedDB and localStorage) holds the saved wallet connection
 * and the NIP-46 app keys, encrypted, together with the wrap key that opens them
 * (docs/secrets-at-rest.md). A backup copy is therefore a usable spending credential
 * (security review 2026-12-15, M5). `allowBackup="false"` alone is not enough: Android 12+
 * ignores it for device-to-device transfer when the app targets API 31 or higher (measured on
 * an Android 16 emulator: the system still ran the app's backup agent), and only the
 * `<device-transfer>` rules stop it there. So all three must hold:
 *   - the manifest sets allowBackup="false" and names both rules files;
 *   - data_extraction_rules.xml (Android 12+) excludes every domain in <cloud-backup> AND <device-transfer>;
 *   - backup_rules.xml (Android 11 and lower) excludes every domain.
 * An <include> anywhere would put data back into a backup, so none is allowed.
 * A failure here means a backup would carry the wallet again: fix the file it names.
 */

const ROOT = path.join(__dirname, '..');
const MAIN = path.join(ROOT, 'android/app/src/main');
const MANIFEST = path.join(MAIN, 'AndroidManifest.xml');
const DATA_EXTRACTION = path.join(MAIN, 'res/xml/data_extraction_rules.xml');
const FULL_BACKUP = path.join(MAIN, 'res/xml/backup_rules.xml');

/** Every domain the backup rules accept (developer.android.com/identity/data/autobackup). */
const DOMAINS = [
  'root',
  'file',
  'database',
  'sharedpref',
  'external',
  'device_root',
  'device_file',
  'device_database',
  'device_sharedpref',
];

function read(file: string): string {
  // Comments may quote attributes; only the markup counts.
  return fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = m[2];
  return out;
}

/** The domains that one block excludes with path "." (the whole domain). */
function wholeDomainExcludes(block: string): Set<string> {
  const out = new Set<string>();
  for (const m of block.matchAll(/<exclude\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (a.path === '.' || a.path === './') out.add(a.domain);
  }
  return out;
}

function assertExcludesAll(block: string, where: string) {
  assert.doesNotMatch(block, /<include\b/, `${where}: an <include> puts data back into the backup`);
  const excluded = wholeDomainExcludes(block);
  const missing = DOMAINS.filter((d) => !excluded.has(d));
  assert.deepEqual(missing, [], `${where}: add <exclude domain="…" path="." /> for: ${missing.join(', ')}`);
}

test('the manifest turns backup off and names both rules files', () => {
  const tags = read(MANIFEST).match(/<application\b[^>]*>/g) ?? [];
  assert.equal(tags.length, 1, 'AndroidManifest.xml: expected one <application> tag');
  const a = attrs(tags[0]);
  assert.equal(a['android:allowBackup'], 'false', 'AndroidManifest.xml: android:allowBackup must be "false"');
  assert.equal(
    a['android:dataExtractionRules'],
    '@xml/data_extraction_rules',
    'AndroidManifest.xml: android:dataExtractionRules must name @xml/data_extraction_rules (Android 12+)',
  );
  assert.equal(
    a['android:fullBackupContent'],
    '@xml/backup_rules',
    'AndroidManifest.xml: android:fullBackupContent must name @xml/backup_rules (Android 11 and lower)',
  );
});

test('Android 12+: cloud backup and device transfer exclude every domain', () => {
  const xml = read(DATA_EXTRACTION);
  assert.doesNotMatch(xml, /<include\b/, 'data_extraction_rules.xml: an <include> puts data back into the backup');
  for (const section of ['cloud-backup', 'device-transfer']) {
    const blocks = [...xml.matchAll(new RegExp(`<${section}\\b[^>]*>([\\s\\S]*?)</${section}>`, 'g'))];
    // A missing section means that mode copies everything.
    assert.equal(blocks.length, 1, `data_extraction_rules.xml: expected one <${section}> section`);
    assertExcludesAll(blocks[0][1], `data_extraction_rules.xml <${section}>`);
  }
});

test('Android 11 and lower: full backup excludes every domain', () => {
  const xml = read(FULL_BACKUP);
  const blocks = [...xml.matchAll(/<full-backup-content\b[^>]*>([\s\S]*?)<\/full-backup-content>/g)];
  assert.equal(blocks.length, 1, 'backup_rules.xml: expected one <full-backup-content> element');
  assertExcludesAll(blocks[0][1], 'backup_rules.xml');
});
