// electron-builder hook: turns off Electron switches that would let other programs run code as Tiggo.
module.exports = async (context) => {
  const { FuseVersion, FuseV1Options } = require('@electron/fuses');
  await context.packager.addElectronFuses(context, {
    version: FuseVersion.V1,
    // On the Mac the agents' hook runs with Tiggo's own runtime (ELECTRON_RUN_AS_NODE)
    [FuseV1Options.RunAsNode]: context.electronPlatformName !== 'win32',
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.OnlyLoadAppFromAsar]: true
  });
};
