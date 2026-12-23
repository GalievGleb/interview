const { execFileSync } = require('node:child_process');
const path = require('node:path');
const packageJson = require('./package.json');
const { loadGoogleOAuthMetadata } = require('./build/googleOAuthMetadata.cjs');

function gitShortSha() {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 8);
  try {
    return execFileSync('git', ['rev-parse', '--short=8', 'HEAD'], {
      cwd: path.resolve(__dirname, '..', '..'),
      encoding: 'utf8',
      windowsHide: true,
    }).trim();
  } catch {
    return 'local';
  }
}

const base = packageJson.build;
const alphaVersion = `${packageJson.version}-alpha.g${gitShortSha()}`;
const googleOAuthMetadata = loadGoogleOAuthMetadata();
if (!googleOAuthMetadata.googleOAuthClientId || !googleOAuthMetadata.googleOAuthClientSecret) {
  throw new Error('Alpha requires complete Desktop OAuth config (.google_oauth_client.json or SKILLCUE_GOOGLE_OAUTH_CONFIG)');
}

module.exports = {
  ...base,
  appId: 'com.interview.assistant.alpha',
  productName: 'SkillCue Alpha',
  directories: {
    ...base.directories,
    output: 'release-alpha',
  },
  nsis: {
    ...base.nsis,
    artifactName: 'SkillCue-Alpha-Setup.${ext}',
  },
  extraResources: [
    ...(base.extraResources ?? []),
    { from: '../../extensions/skillcue-chrome', to: 'skillcue-chrome', filter: ['**/*'] },
    {
      from: '../../tests/stt-benchmark/cases.json',
      to: 'tests/stt-benchmark/cases.json',
    },
    {
      from: '../../tests/voice/audio',
      to: 'tests/voice/audio',
      filter: ['*.wav'],
    },
  ],
  publish: null,
  protocols: [
    {
      name: 'SkillCue Alpha',
      schemes: ['skillcue-alpha'],
    },
  ],
  extraMetadata: {
    ...(base.extraMetadata ?? {}),
    name: 'skillcue-alpha',
    version: alphaVersion,
    buildChannel: 'alpha',
    accountApiUrl: process.env.SKILLCUE_ACCOUNT_API_URL?.trim() || 'https://skill-cue.ru/account',
    ...googleOAuthMetadata,
  },
};
