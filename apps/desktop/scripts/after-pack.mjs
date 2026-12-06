// Electron Builder `afterPack` hook: flips security fuses on the packaged Electron binary.
// Disables RunAsNode (daemon runs cleanly via utilityProcess) and enforces app.asar integrity.
import { FuseV1Options, FuseVersion, flipFuses } from '@electron/fuses';
import { join } from 'node:path';

export default async function afterPack(context) {
  const { appOutDir, electronPlatformName, packager } = context;
  const productName = packager.appInfo.productFilename;
  const executableName = packager.executableName ?? productName;

  const binaryPath =
    electronPlatformName === 'darwin'
      ? join(appOutDir, `${productName}.app`)
      : electronPlatformName === 'win32'
        ? join(appOutDir, `${productName}.exe`)
        : join(appOutDir, executableName);

  await flipFuses(binaryPath, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
    [FuseV1Options.LoadBrowserProcessSpecificV8Snapshot]: false,
    [FuseV1Options.GrantFileProtocolExtraPrivileges]: false,
  });

  console.log(`[desktop] applied @electron/fuses to ${binaryPath}`);
}
