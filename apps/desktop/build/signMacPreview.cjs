const { execFileSync } = require('node:child_process');
const path = require('node:path');

module.exports = async function signMacPreview(context) {
  if (context.electronPlatformName !== 'darwin') return;
  if (process.env.CSC_LINK) return;

  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const entitlements = path.join(__dirname, 'entitlements.mac.plist');
  execFileSync('codesign', [
    '--force', '--deep', '--sign', '-', '--options', 'runtime',
    '--entitlements', entitlements, app,
  ], { stdio: 'inherit' });
  execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
  const embedded = execFileSync('codesign', ['-d', '--entitlements', ':-', app], { encoding: 'utf8' });
  if (!embedded.includes('com.apple.security.device.audio-input')) {
    throw new Error(`Missing com.apple.security.device.audio-input entitlement in ${app}`);
  }
};
