/**
 * 六平台 / 架构分包矩阵（与 otools-fileshare / otools-releasehub / otools-linuxdo
 * 的分包约定一致）：Release 里放 <packid>-<version>-<suffix>.oplg，市场侧用
 * 对应的 packageUrl* 字段，并置 packageMode=1（客户端按平台优先下载，失败回退）。
 *
 * 与纯前端插件不同，localsend 每个平台包内必须带**对应架构**的 native 库。
 * CI native matrix 用原生 runner 编出带架构后缀的源文件（见 native-build.yml）：
 *   Windows-x64.dll / Windows-arm64.dll / Linux-x64.so / Linux-arm64.so /
 *   macOS-arm64.dylib / macOS-x86_64.dylib
 * 打包时包内一律改回宿主默认名 lib/Windows.dll | lib/Linux.so | lib/macOS.dylib。
 */
export const PLATFORM_TARGETS = Object.freeze([
  { platform: 'windows', arch: 'x64',   suffix: 'windows',      field: 'packageUrlWindows',    source: 'Windows-x64.dll',     entry: 'lib/Windows.dll' },
  { platform: 'windows', arch: 'arm64', suffix: 'windows-arm',  field: 'packageUrlWindowsArm',  source: 'Windows-arm64.dll',   entry: 'lib/Windows.dll' },
  { platform: 'linux',   arch: 'x64',   suffix: 'linux',        field: 'packageUrlLinux',       source: 'Linux-x64.so',        entry: 'lib/Linux.so' },
  { platform: 'linux',   arch: 'arm64', suffix: 'linux-arm',    field: 'packageUrlLinuxArm',    source: 'Linux-arm64.so',      entry: 'lib/Linux.so' },
  { platform: 'macos',   arch: 'arm64', suffix: 'macos',        field: 'packageUrlMacos',       source: 'macOS-arm64.dylib',   entry: 'lib/macOS.dylib' },
  { platform: 'macos',   arch: 'x64',   suffix: 'macos-intel',  field: 'packageUrlMacosIntel',  source: 'macOS-x86_64.dylib', entry: 'lib/macOS.dylib' },
]);

/** 宿主从插件包里加载的默认库名（六平台包内都改成这些名字）。 */
export const HOST_LIB_NAMES = Object.freeze(['Windows.dll', 'Linux.so', 'macOS.dylib']);

export function platformPackageName(packid, version, suffix) {
  return `${packid}-${version}-${suffix}.oplg`;
}

export function combinedPackageName(packid, version) {
  return `${packid}-${version}.oplg`;
}

/** 给定发布模式，返回本次应出现的全部 .oplg 文件名。 */
export function expectedPackageNames(packid, version, platformPackages) {
  return platformPackages
    ? PLATFORM_TARGETS.map((target) => platformPackageName(packid, version, target.suffix))
    : [combinedPackageName(packid, version)];
}

/** 按 --platform/--arch 解析目标；macOS 必须显式给 arch。 */
export function resolveTarget(platform, arch) {
  if (!platform) return null;
  const normalized = String(platform).toLowerCase();
  const normalizedArch = arch ? String(arch).toLowerCase() : '';
  const candidates = PLATFORM_TARGETS.filter((target) => target.platform === normalized);
  if (!candidates.length) {
    throw new Error(`未知 --platform：${platform}（支持 windows/linux/macos）`);
  }
  const target = normalizedArch
    ? candidates.find((item) => item.arch === normalizedArch)
    : (candidates.length === 1 ? candidates[0] : null);
  if (!target) {
    throw new Error(`平台 ${platform} 需要明确 --arch（支持 ${candidates.map((item) => item.arch).join('/')}）`);
  }
  return target;
}
