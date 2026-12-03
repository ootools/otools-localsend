/**
 * 打包 otools-localsend 为 .oplg（otools-fileshare 六平台同款管线）。
 * 包内：plugin.json（生产清单：去 devUrl/quickDev、native.autoReload=false、
 * 版本号与文件名一致）、logo.svg、许可文件、dist/**、lib/<平台库>。
 *
 * 两种模式：
 *  1) 六平台分包（推荐，packageMode=1）：
 *     --platform windows|linux|macos [--arch x64|arm64]
 *     macOS 必须显式 --arch；windows/linux 缺省 x64。
 *     从 lib/ 里挑出带架构后缀的源文件（如 Windows-arm64.dll），
 *     包内改回宿主默认名 lib/Windows.dll，输出到 dist-pack/<suffix>/ 子目录。
 *     六个包各自带 SHA256SUMS，互不覆盖。
 *  2) 三平台合包（兼容旧流程，packageMode=0）：
 *     --platform all（默认），lib/ 下三个宿主默认名库都在，打一个通用 oplg。
 *
 * 用法：node scripts/pack-plugin.mjs [--out dist-pack] [--version 0.5.1]
 *       [--platform all|windows|linux|macos] [--arch x64|arm64]
 *       [--require-all-platforms]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { option, walk, writeZip, validateManifest, validateEntries, PLATFORM_LIBS, requireAllPlatformLibraries } from './package-utils.mjs';
import { resolveTarget } from './platform-packages.mjs';

try {
  const root = path.resolve(option('root', path.join(path.dirname(fileURLToPath(import.meta.url)), '..')));
  const source = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  const version = option('version', source.version);
  if (!version) throw new Error('No version (pass --version or set plugin.json version)');
  const platformArg = option('platform', 'all');
  const archArg = option('arch', '');
  const target = platformArg === 'all' ? null : resolveTarget(platformArg, archArg);
  const manifest = { ...source, version, native: { ...source.native, autoReload: false } };
  delete manifest.devUrl;
  delete manifest.quickDev;
  validateManifest(manifest);
  const entries = new Map([['plugin.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)]]);
  for (const name of ['logo.svg', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'UPSTREAM.md']) {
    if (fs.existsSync(path.join(root, name))) entries.set(name, fs.readFileSync(path.join(root, name)));
  }
  // dist 与许可文件无条件收集；lib 由目标模式决定（见下）。
  for (const directory of ['dist', 'LICENSES']) {
    const full = path.join(root, directory);
    if (!fs.existsSync(full)) continue;
    for (const relative of walk(full)) entries.set(`${directory}/${relative}`, fs.readFileSync(path.join(full, relative)));
  }
  let suffix;
  let artifactDir;
  if (target) {
    // 六平台分包：只收该架构的源文件，包内改名回宿主默认名。
    const sourcePath = path.join(root, 'lib', target.source);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`lib/${target.source} 不存在（请先用 native-build 或 build-native.mjs --arch 产出对应架构库）`);
    }
    entries.set(target.entry, fs.readFileSync(sourcePath));
    suffix = `-${target.suffix}`;
    artifactDir = path.resolve(root, option('out', 'dist-pack'), target.suffix);
  } else {
    // 合包：只收三个宿主默认名库；带架构后缀的源文件只服务六平台分包。
    for (const name of Object.values(PLATFORM_LIBS)) {
      const full = path.join(root, 'lib', name);
      if (fs.existsSync(full)) entries.set(`lib/${name}`, fs.readFileSync(full));
    }
    if (process.argv.includes('--require-all-platforms')) requireAllPlatformLibraries(entries);
    suffix = '';
    artifactDir = path.resolve(root, option('out', 'dist-pack'));
  }
  const libraries = validateEntries(manifest, entries);
  if (target && (libraries.length !== 1 || libraries[0] !== target.entry)) {
    throw new Error(`Expected only ${target.entry}, found ${libraries.join(', ') || 'none'}`);
  }
  const filename = `${manifest.packid}-${manifest.version}${suffix}.oplg`;
  fs.mkdirSync(artifactDir, { recursive: true });
  fs.writeFileSync(path.join(artifactDir, filename), writeZip([...entries].map(([name, data]) => ({ name, data }))));
  for (const name of ['plugin.json', 'logo.svg']) fs.writeFileSync(path.join(artifactDir, name), entries.get(name));
  fs.writeFileSync(
    path.join(artifactDir, 'meta.json'),
    `${JSON.stringify({ file: filename, packid: manifest.packid, uuid: manifest.uuid, version: manifest.version, platform: target?.platform ?? 'all', arch: target?.arch ?? null, suffix: target?.suffix ?? '', entries: entries.size, nativeLibraries: libraries }, null, 2)}\n`,
  );
  mergeSums(artifactDir, [filename, 'plugin.json', 'logo.svg']);
  console.log(`Packaged ${path.join(artifactDir, filename)} (platform=${target?.platform ?? 'all'}${target ? `/${target.arch}` : ''}; ${entries.size} files; ${libraries.join(', ')})`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

/** SHA256SUMS 按「本次写出的文件」合并：重写同名行，剔除产物已不存在的过期行。 */
function mergeSums(output, names) {
  const sumsPath = path.join(output, 'SHA256SUMS');
  const previous = fs.existsSync(sumsPath)
    ? fs.readFileSync(sumsPath, 'utf8').split(/\r?\n/).filter(Boolean)
    : [];
  const stale = previous.filter((line) => {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!match) return false;
    const name = match[2];
    return !names.includes(name) && fs.existsSync(path.join(output, name));
  });
  const fresh = names.map((name) => `${createHash('sha256').update(fs.readFileSync(path.join(output, name))).digest('hex')}  ${name}`);
  fs.writeFileSync(sumsPath, `${[...stale, ...fresh].join('\n')}\n`);
}
