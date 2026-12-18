#!/usr/bin/env node
const { execFileSync } = require('node:child_process');

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);

const forbiddenTracked = tracked.filter((file) =>
  /(^|\/)(\.env($|\.)|backend\/dist\/|.*\.(pem|key|pfx|p12|crt))$/i.test(file)
);

const trackedText = tracked.join('\n');
const forbiddenSecrets = [
  'nuzum_app_rls_enforced_2026',
  'NuzumSuperSecret2026!',
];

const leakedSecrets = forbiddenSecrets.filter((secret) => trackedText.includes(secret));

const insecureTlsFiles = tracked.filter((file) => {
  if (!/\.(js|ts|json|yml|yaml|env|md)$/i.test(file)) return false;
  const contents = require('node:fs').readFileSync(file, 'utf8');
  return /rejectUnauthorized\s*:\s*false/i.test(contents);
});

if (forbiddenTracked.length || leakedSecrets.length || insecureTlsFiles.length) {
  if (forbiddenTracked.length) {
    console.error('Tracked sensitive/generated files:');
    forbiddenTracked.forEach((file) => console.error(`- ${file}`));
  }
  if (leakedSecrets.length) {
    console.error('Known insecure secret literals are present in tracked paths.');
  }
  if (insecureTlsFiles.length) {
    console.error('Tracked files disable database TLS certificate verification:');
    insecureTlsFiles.forEach((file) => console.error(`- ${file}`));
  }
  process.exit(1);
}

console.log(`Security gate passed: ${tracked.length} tracked paths checked.`);
