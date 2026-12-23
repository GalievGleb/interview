const packageJson = require('./package.json');
const { loadGoogleOAuthMetadata } = require('./build/googleOAuthMetadata.cjs');
const { validateStablePackage } = require('./build/stableReleaseGate.cjs');
const path = require('node:path');

const googleOAuthMetadata = loadGoogleOAuthMetadata();
if (!googleOAuthMetadata.googleOAuthClientId || !googleOAuthMetadata.googleOAuthClientSecret) {
  throw new Error('Windows Stable requires complete Desktop OAuth config');
}

module.exports = {
  ...packageJson.build,
  // Keep appId, productName, protocols and Electron's historical stable profile.
  publish: {
    provider: 'github', owner: 'adelinaa1997-a11y', repo: 'SkillCue', releaseType: 'release',
  },
  extraMetadata: {
    ...(packageJson.build.extraMetadata ?? {}),
    buildChannel: 'stable',
    accountApiUrl: process.env.SKILLCUE_ACCOUNT_API_URL?.trim() || 'https://skill-cue.ru/account',
    ...googleOAuthMetadata,
  },
  afterAllArtifactBuild: async (context) => {
    validateStablePackage(path.join(context.outDir, 'win-unpacked', 'resources'), packageJson.version);
    return [];
  },
};
