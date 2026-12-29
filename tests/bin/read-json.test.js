const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const install = require('../../bin/install');
const uninstall = require('../../bin/uninstall');
const { selfHealHooks } = require('../../watcher/quota-watcher');

const REPO_ROOT = path.join(__dirname, '..', '..');
// a real-looking settings file with one missing brace
const BROKEN = '{"env":{"MY_KEY":"do-not-print-me"},"permissions":{"allow":["Bash(ls)"]}';
const UNREADABLE = { code: 'GUARDIAN_UNREADABLE_JSON' };

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cqg-readjson-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function settingsWith(t, content) {
  const file = path.join(tempHome(t), 'settings.json');
  fs.writeFileSync(file, content);
  return file;
}

test('every step that writes settings.json refuses one it cannot parse and leaves it as it was', (t) => {
  const steps = {
    installHooks: install.installHooks,
    installStatusLine: install.installStatusLine,
    installBar: install.installBar,
    uninstallHooks: uninstall.uninstallHooks,
    uninstallStatusLine: uninstall.uninstallStatusLine,
    uninstallBar: uninstall.uninstallBar,
  };
  for (const [name, step] of Object.entries(steps)) {
    const settingsFilePath = settingsWith(t, BROKEN);
    assert.throws(() => step({ settingsFilePath, repoRoot: REPO_ROOT }), UNREADABLE, name);
    assert.strictEqual(fs.readFileSync(settingsFilePath, 'utf8'), BROKEN, name);
  }
});

test('valid JSON that is not an object, or a path that cannot be read, is refused too', (t) => {
  // a folder in its place fails to read with something other than ENOENT
  assert.throws(() => install.installHooks({ settingsFilePath: tempHome(t), repoRoot: REPO_ROOT }), UNREADABLE);

  for (const content of ['[]', 'null', '"text"']) {
    const settingsFilePath = settingsWith(t, content);
    assert.throws(() => install.installHooks({ settingsFilePath, repoRoot: REPO_ROOT }), UNREADABLE, content);
    assert.strictEqual(fs.readFileSync(settingsFilePath, 'utf8'), content);
  }
});

test('a broken Guardian config is refused instead of replaced with the defaults', (t) => {
  const configFilePath = settingsWith(t, '{"plan":"pro",');
  assert.throws(() => install.installConfig({ configFilePath }), UNREADABLE);
  assert.strictEqual(fs.readFileSync(configFilePath, 'utf8'), '{"plan":"pro",');
});

test('settings.json saved with a BOM keeps the user settings; an empty one counts as new', (t) => {
  const withBom = settingsWith(t, '\uFEFF{"model":"opus"}');
  const merged = install.installHooks({ settingsFilePath: withBom, repoRoot: REPO_ROOT });
  assert.strictEqual(merged.model, 'opus');
  assert.strictEqual(JSON.parse(fs.readFileSync(withBom, 'utf8')).model, 'opus');

  const empty = settingsWith(t, '\n');
  assert.ok(install.installHooks({ settingsFilePath: empty, repoRoot: REPO_ROOT }).hooks.PreToolUse);
});

test('install and uninstall stop before writing anything, exit 1 and never print the file', (t) => {
  for (const script of ['install.js', 'uninstall.js']) {
    const home = tempHome(t);
    const settingsFilePath = path.join(home, '.claude', 'settings.json');
    fs.mkdirSync(path.dirname(settingsFilePath), { recursive: true });
    fs.writeFileSync(settingsFilePath, BROKEN);

    const result = spawnSync(process.execPath, [path.join(REPO_ROOT, 'bin', script)], {
      env: { ...process.env, CQG_HOME: home },
      encoding: 'utf8',
    });

    assert.strictEqual(result.status, 1, script);
    assert.ok(result.stderr.includes(settingsFilePath), script);
    assert.ok(!/do-not-print-me|\n\s+at /.test(result.stdout + result.stderr), script);
    assert.deepStrictEqual(fs.readdirSync(home, { recursive: true }).sort(), ['.claude', path.join('.claude', 'settings.json')], script);
    assert.strictEqual(fs.readFileSync(settingsFilePath, 'utf8'), BROKEN, script);
  }
});

test('the watcher self-heal does not overwrite a settings.json it cannot parse', (t) => {
  const settingsFilePath = settingsWith(t, BROKEN);
  const sent = [];
  assert.throws(() => selfHealHooks({ settingsFilePath, repoRoot: REPO_ROOT, notifySend: (...a) => sent.push(a) }), UNREADABLE);
  assert.strictEqual(fs.readFileSync(settingsFilePath, 'utf8'), BROKEN);
  assert.deepStrictEqual(sent, []);
});
