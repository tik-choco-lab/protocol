// Copy the dependency-free canonical module without touching other vendored files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const protocol = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.dirname(protocol);
const source = fs.readFileSync(path.join(protocol, 'docs/data-contracts/reference/mistlibDiagnostics.ts'));
const args = process.argv.slice(2);
const check = args.includes('--check');
const apps = args.filter(arg => arg !== '--check');
if (!apps.length) {
  console.log('Usage: node protocol/scripts/sync-mistlib-diagnostics.mjs tc-chat tc-translate [--check]');
  process.exit(0);
}
// Validate every destination before writing. Explicit opt-in; never mass-update apps.
const targets = apps.map(app => {
  if (!/^tc-[a-z0-9-]+$/.test(app)) throw new Error(`Invalid app: ${app}`);
  const root = path.join(workspace, app);
  if (!fs.existsSync(path.join(root, 'package.json'))) throw new Error(`App not found: ${app}`);
  return { app, file: path.join(root, 'src/vendor/mistlibDiagnostics.ts') };
});
for (const { app, file } of targets) {
  const same = fs.existsSync(file) && source.equals(fs.readFileSync(file));
  console.log(`${app}: ${same ? 'unchanged' : check ? 'out of sync' : 'updated'}`);
  if (same) continue;
  if (check) { process.exitCode = 1; continue; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
}
