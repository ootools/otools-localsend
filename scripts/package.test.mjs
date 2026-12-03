/** Packaging checks run in isolated fixtures; never replace the real DLL. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { writeZip, readZip, validateManifest, validateEntries } from './package-utils.mjs';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const manifest = {
  packid: 'otools-localsend', uuid: 'otools-localsend', version: '0.1.0',
  entry: 'dist/index.html', openMode: 'panel',
  native: { enabled: true, libDir: 'lib', autoReload: false },
  autostart: { enabled: true, once: true, tasks: [{ command: 'start_localsend', args: {} }] },
};

function fixtureEntries() {
  return new Map([
    ['plugin.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
    ['logo.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['LICENSE', Buffer.from('Test license fixture')],
    ['THIRD_PARTY_NOTICES.md', Buffer.from('Test notices fixture')],
    ['UPSTREAM.md', Buffer.from('Test provenance fixture')],
    ['LICENSES/sdk-MIT.txt', Buffer.from('Test SDK license fixture')],
    ['dist/index.html', Buffer.from('<script type="module" src="./assets/index.js"></script>')],
    ['dist/assets/index.js', Buffer.from('window.otools&&console.log("bridge")')],
    ['lib/Windows.dll', Buffer.from('MZ\0otools_plugin_invoke\0otools_plugin_free\0')],
  ]);
}

/** 注入 CI native matrix 产出的六平台架构库（仅六平台测试需要）。 */
function addArchLibraries(root) {
  const bytes = {
    'Windows-x64.dll': 'MZ\0otools_plugin_invoke\0otools_plugin_free\0',
    'Windows-arm64.dll': 'MZ\0otools_plugin_invoke\0otools_plugin_free\0',
    'Linux-x64.so': 'ELF\0otools_plugin_invoke\0otools_plugin_free\0',
    'Linux-arm64.so': 'ELF\0otools_plugin_invoke\0otools_plugin_free\0',
    'macOS-arm64.dylib': 'MAC\0otools_plugin_invoke\0otools_plugin_free\0',
    'macOS-x86_64.dylib': 'MAC\0otools_plugin_invoke\0otools_plugin_free\0',
  };
  for (const [name, data] of Object.entries(bytes)) {
    fs.writeFileSync(path.join(root, 'lib', name), Buffer.from(data));
  }
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'otools-localsend-package-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, data] of fixtureEntries()) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, data);
  }
  return root;
}

function run(script, root, ...args) {
  return spawnSync(process.execPath, [path.join(scripts, script), '--root', root, ...args], {
    cwd: scripts, encoding: 'utf8', timeout: 30_000,
  });
}

function output(result) {
  return `${result.stdout ?? ''}${result.stderr ?? ''}`;
}

function updateSums(out) {
  const names = [...fs.readdirSync(out).filter((name) => name.endsWith('.oplg')).sort(), 'plugin.json', 'logo.svg'];
  fs.writeFileSync(path.join(out, 'SHA256SUMS'), names.map((name) =>
    `${createHash('sha256').update(fs.readFileSync(path.join(out, name))).digest('hex')}  ${name}`,
  ).join('\n') + '\n');
}

test('ZIP roundtrip preserves all file bytes', () => {
  const entries = fixtureEntries();
  const result = readZip(writeZip([...entries].map(([name, data]) => ({ name, data }))));
  assert.equal(result.size, entries.size);
  for (const [name, bytes] of entries) assert.deepEqual(result.get(name), bytes);
});

test('archive paths reject traversal, absolute paths and duplicates', () => {
  for (const name of ['../evil', 'C:/evil', '/etc/passwd', 'dist/../evil']) {
    assert.throws(() => writeZip([{ name, data: Buffer.from('x') }]), /Invalid archive path/);
  }
  assert.throws(() => writeZip([
    { name: 'a.txt', data: Buffer.from('one') },
    { name: 'a.txt', data: Buffer.from('two') },
  ]), /duplicate/i);
});

test('manifest requires the native receiver and once-only autostart', () => {
  assert.throws(() => validateManifest({ ...manifest, packid: 'other' }), /packid/);
  assert.throws(() => validateManifest({ ...manifest, uuid: 'other' }), /uuid/);
  assert.throws(() => validateManifest({ ...manifest, autostart: undefined }), /autostart/);
  assert.throws(() => validateManifest({ ...manifest, autostart: { ...manifest.autostart, enabled: false } }), /autostart/);
  assert.throws(() => validateManifest({ ...manifest, autostart: { ...manifest.autostart, once: false } }), /autostart/);
  assert.throws(() => validateManifest({ ...manifest, native: { enabled: false, libDir: 'lib' } }), /native/);
});

test('cross-platform packages are valid; zero libraries are not', () => {
  const macOnly = fixtureEntries();
  macOnly.set('lib/macOS.dylib', macOnly.get('lib/Windows.dll'));
  macOnly.delete('lib/Windows.dll');
  const libraries = validateEntries(manifest, macOnly);
  assert.deepEqual(libraries, ['lib/macOS.dylib']);

  const none = fixtureEntries();
  none.delete('lib/Windows.dll');
  assert.throws(() => validateEntries(manifest, none), /native library/i);
});

test('entry bundle needs package-relative assets and the bridge', () => {
  const absolute = fixtureEntries();
  absolute.set('dist/index.html', Buffer.from('<script src="/assets/index.js"></script>'));
  assert.throws(() => validateEntries(manifest, absolute), /package-relative/);
  const missing = fixtureEntries();
  missing.delete('dist/assets/index.js');
  assert.throws(() => validateEntries(manifest, missing), /Missing frontend asset/);
  const noBridge = fixtureEntries();
  noBridge.set('dist/assets/index.js', Buffer.from('console.log(1)'));
  assert.throws(() => validateEntries(manifest, noBridge), /bridge marker/);
});

test('pack then verify produces a production archive without unrelated data', (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ ...manifest, devUrl: 'http://127.0.0.1:6497', quickDev: true }));
  fs.writeFileSync(path.join(root, 'user-private-key.pem'), 'must never ship');
  assert.equal(run('pack-plugin.mjs', root).status, 0);
  const checked = run('verify-plugin.mjs', root);
  assert.equal(checked.status, 0, output(checked));
  const out = path.join(root, 'dist-pack');
  const entries = readZip(fs.readFileSync(path.join(out, 'otools-localsend-0.1.0.oplg')));
  assert.ok(entries.has('lib/Windows.dll'));
  assert.ok(entries.has('LICENSES/sdk-MIT.txt'));
  assert.ok(!entries.has('user-private-key.pem'));
  const packaged = JSON.parse(entries.get('plugin.json'));
  assert.equal(packaged.devUrl, undefined);
  assert.equal(packaged.quickDev, undefined);
  assert.equal(packaged.native.autoReload, false);
});

test('verify rejects corrupted SHA256 without trusting metadata', (t) => {
  const root = fixture(t);
  assert.equal(run('pack-plugin.mjs', root).status, 0);
  const file = path.join(root, 'dist-pack', 'otools-localsend-0.1.0.oplg');
  const bytes = fs.readFileSync(file);
  bytes[Math.floor(bytes.length / 2)] ^= 0xff;
  fs.writeFileSync(file, bytes);
  const result = run('verify-plugin.mjs', root);
  assert.notEqual(result.status, 0);
  assert.match(output(result), /SHA256 mismatch/);
});

test('verify rejects a corrupt ZIP CRC even after checksums are recomputed', (t) => {
  const root = fixture(t);
  assert.equal(run('pack-plugin.mjs', root).status, 0);
  const out = path.join(root, 'dist-pack');
  const filename = path.join(out, 'otools-localsend-0.1.0.oplg');
  const bytes = fs.readFileSync(filename);
  const central = bytes.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(central > 0);
  bytes[central + 16] ^= 0xff;
  fs.writeFileSync(filename, bytes);
  updateSums(out);
  const result = run('verify-plugin.mjs', root);
  assert.notEqual(result.status, 0);
  assert.match(output(result), /ZIP CRC\/size mismatch/);
});

test('verify rejects a missing native DLL even with a valid ZIP and checksums', (t) => {
  const root = fixture(t);
  assert.equal(run('pack-plugin.mjs', root).status, 0);
  const out = path.join(root, 'dist-pack');
  const filename = path.join(out, 'otools-localsend-0.1.0.oplg');
  const entries = readZip(fs.readFileSync(filename));
  entries.delete('lib/Windows.dll');
  fs.writeFileSync(filename, writeZip([...entries].map(([name, data]) => ({ name, data }))));
  updateSums(out);
  const result = run('verify-plugin.mjs', root);
  assert.notEqual(result.status, 0);
  assert.match(output(result), /native library/i);
});

test('pack rejects missing ABI symbols without modifying the actual build', (t) => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, 'lib', 'Windows.dll'), 'MZ invalid plugin');
  const result = run('pack-plugin.mjs', root);
  assert.notEqual(result.status, 0);
  assert.match(output(result), /otools_plugin_invoke/);
});

test('pack --platform/--arch ships one renamed library per six-platform package', (t) => {
  const root = fixture(t);
  addArchLibraries(root);
  fs.writeFileSync(path.join(root, 'lib', 'macOS.dylib'), Buffer.from('MZ\0otools_plugin_invoke\0otools_plugin_free\0'));
  fs.writeFileSync(path.join(root, 'lib', 'Linux.so'), Buffer.from('ELF\0otools_plugin_invoke\0otools_plugin_free\0'));

  const variants = [
    ['windows', 'x64', 'windows', 'lib/Windows.dll'],
    ['windows', 'arm64', 'windows-arm', 'lib/Windows.dll'],
    ['linux', 'x64', 'linux', 'lib/Linux.so'],
    ['linux', 'arm64', 'linux-arm', 'lib/Linux.so'],
    ['macos', 'arm64', 'macos', 'lib/macOS.dylib'],
    ['macos', 'x64', 'macos-intel', 'lib/macOS.dylib'],
  ];
  for (const [platform, arch, suffix] of variants) {
    const result = run('pack-plugin.mjs', root, '--platform', platform, '--arch', arch);
    assert.equal(result.status, 0, `${platform}/${arch}: ${output(result)}`);
    const dir = path.join(root, 'dist-pack', suffix);
    assert.ok(fs.existsSync(path.join(dir, `otools-localsend-0.1.0-${suffix}.oplg`)), `missing ${suffix} package`);
    const checked = run('verify-plugin.mjs', root, '--out', path.join('dist-pack', suffix));
    assert.equal(checked.status, 0, `${suffix}: ${output(checked)}`);
  }
  // 每个分包只含一个宿主默认名库，且内容来自正确架构源文件。
  const read = (suffix, lib) => readZip(fs.readFileSync(path.join(root, 'dist-pack', suffix, `otools-localsend-0.1.0-${suffix}.oplg`))).get(lib);
  assert.deepEqual(read('windows', 'lib/Windows.dll'), Buffer.from('MZ\0otools_plugin_invoke\0otools_plugin_free\0'));
  assert.deepEqual(read('macos-intel', 'lib/macOS.dylib'), Buffer.from('MAC\0otools_plugin_invoke\0otools_plugin_free\0'));
  const winArm = readZip(fs.readFileSync(path.join(root, 'dist-pack', 'windows-arm', 'otools-localsend-0.1.0-windows-arm.oplg')));
  assert.ok(winArm.has('lib/Windows.dll') && !winArm.has('lib/Windows-arm64.dll'));

  // 合包（all）仍带三个宿主默认名库。
  assert.equal(run('pack-plugin.mjs', root).status, 0);
  const universal = readZip(fs.readFileSync(path.join(root, 'dist-pack', 'otools-localsend-0.1.0.oplg')));
  for (const lib of ['lib/Windows.dll', 'lib/macOS.dylib', 'lib/Linux.so']) {
    assert.ok(universal.has(lib), `${lib} missing from universal package`);
  }
});

test('release packaging refuses to call an incomplete library set universal', (t) => {
  const root = fixture(t);
  const result = run('pack-plugin.mjs', root, '--require-all-platforms');
  assert.notEqual(result.status, 0, 'release packaging silently accepted a Windows-only universal package');
  assert.match(output(result), /Missing release library.*macOS\.dylib/);
});

test('release verification rejects an incomplete universal package', (t) => {
  const root = fixture(t);
  assert.equal(run('pack-plugin.mjs', root).status, 0);
  const result = run('verify-plugin.mjs', root, '--require-all-platforms');
  assert.notEqual(result.status, 0, 'release verification silently accepted an incomplete release');
  assert.match(output(result), /Missing release package/);
});

test('all six platform packages verify with their architecture-specific library', (t) => {
  const root = fixture(t);
  addArchLibraries(root);
  const symbols = Buffer.from('test ABI fixture\0otools_plugin_invoke\0otools_plugin_free\0');
  fs.writeFileSync(path.join(root, 'lib', 'macOS.dylib'), symbols);
  fs.writeFileSync(path.join(root, 'lib', 'Linux.so'), symbols);
  const variants = [
    ['windows', 'x64'], ['windows', 'arm64'], ['linux', 'x64'],
    ['linux', 'arm64'], ['macos', 'arm64'], ['macos', 'x64'],
  ];
  for (const [platform, arch] of variants) {
    const packed = run('pack-plugin.mjs', root, '--platform', platform, '--arch', arch);
    assert.equal(packed.status, 0, `${platform}/${arch}: ${output(packed)}`);
  }
  const suffixes = ['windows', 'windows-arm', 'linux', 'linux-arm', 'macos', 'macos-intel'];
  for (const suffix of suffixes) {
    const checked = run('verify-plugin.mjs', root, '--out', path.join('dist-pack', suffix));
    assert.equal(checked.status, 0, `${suffix}: ${output(checked)}`);
    assert.match(output(checked), /Verified 1 package/);
  }
  // 篡改某个分包的 native 库后，该目录校验必须拒绝。
  const dir = path.join(root, 'dist-pack', 'windows');
  const oplg = path.join(dir, 'otools-localsend-0.1.0-windows.oplg');
  const entries = readZip(fs.readFileSync(oplg));
  entries.delete('lib/Windows.dll');
  fs.writeFileSync(oplg, writeZip([...entries].map(([name, data]) => ({ name, data }))));
  updateSums(dir);
  const broken = run('verify-plugin.mjs', root, '--out', path.join('dist-pack', 'windows'));
  assert.notEqual(broken.status, 0, 'valid checksums hid a missing native library in the platform package');
});

test('pack rejects an unknown platform selector', (t) => {
  const root = fixture(t);
  const result = run('pack-plugin.mjs', root, '--platform', 'freebsd');
  assert.notEqual(result.status, 0);
  assert.match(output(result), /未知 --platform/);
});

test('universal package never ships stray lib/ files such as keys or arch sources', (t) => {
  const root = fixture(t);
  addArchLibraries(root);
  fs.writeFileSync(path.join(root, 'lib', 'key.pem'), 'private key');
  const result = run('pack-plugin.mjs', root);
  assert.equal(result.status, 0, output(result));
  const entries = readZip(fs.readFileSync(path.join(root, 'dist-pack', 'otools-localsend-0.1.0.oplg')));
  for (const stray of ['lib/key.pem', 'lib/Windows-x64.dll', 'lib/macOS-arm64.dylib']) {
    assert.ok(!entries.has(stray), `${stray} leaked into the universal package`);
  }
  // 架构源文件只能由六平台分包显式挑走。
  const arch = run('pack-plugin.mjs', root, '--platform', 'windows', '--arch', 'x64');
  assert.equal(arch.status, 0, output(arch));
});
