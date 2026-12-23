const path = require('node:path');
const stable = require('./electron-builder.stable.cjs');
const output = process.env.SKILLCUE_CANDIDATE_OUTPUT;
const inputs = process.env.SKILLCUE_CANDIDATE_INPUTS;
if (!output || !inputs) throw new Error('Use scripts/build-stable-candidate.cjs');
module.exports = {
  ...stable,
  npmRebuild: false,
  nodeGypRebuild: false,
  directories: { ...stable.directories, output: path.join(output, 'release') },
  files: [
    'package.json',
    { from: path.join(inputs, 'frontend'), to: 'dist', filter: ['**/*'] },
    { from: path.join(inputs, 'electron'), to: 'dist-electron', filter: ['**/*'] },
    'assets/branding/skillcue-app-icon-512.png',
  ],
  extraResources: [{ from: path.join(inputs, 'backend-dist/skillcue-backend'), to: 'backend', filter: ['**/*'] }],
};
