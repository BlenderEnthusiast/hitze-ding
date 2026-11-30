import {spawnSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));

function dependenciesReady() {
  // Two Sharp builds can bind to the same Windows DLL with incompatible libvips enums.
  // Resolve the packages without loading native code until the tree is consistent.
  try {
    const readJSON = file => JSON.parse(readFileSync(path.join(directory, file), 'utf8'));
    const expected = readJSON('package.json').dependencies.sharp;
    const tree = readJSON('node_modules/.package-lock.json').packages;
    const copies = Object.keys(tree).filter(name => name.endsWith('/sharp'));
    if (process.platform === 'win32' &&
        readJSON('node_modules/@img/sharp-win32-' + process.arch + '/package.json').version !== expected) return false;
    return copies.length === 1 && copies[0] === 'node_modules/sharp' &&
      tree[copies[0]].version === expected && readJSON('node_modules/sharp/package.json').version === expected;
  } catch { return false; }
}

function ensureDependencies() {
  if (dependenciesReady()) return;
  console.log('Installing the pinned campus optimizer dependencies…');
  const args = ['ci', '--include=optional', '--no-audit', '--no-fund'];
  const win = process.platform === 'win32';
  const command = win ? (process.env.ComSpec || 'cmd.exe') : 'npm';
  const result = spawnSync(command, win ? ['/d', '/c', 'npm.cmd', ...args] : args,
    {cwd: directory, stdio: 'inherit'});
  if (result.error) throw result.error;
  if (result.status !== 0 || !dependenciesReady()) {
    throw new Error('Could not install the pinned optimizer dependencies. See the npm output above.');
  }
}

const args = process.argv.slice(2);
const afterBake = args[0] === '--after-bake';
const rootOption = args.find(arg => arg.startsWith('--root='));
const rootArg = afterBake
  ? (rootOption?.slice(7) ?? (args.includes('--root') ? args[args.indexOf('--root') + 1] : undefined))
  : args[0];
const root = path.resolve(rootArg ?? path.join(directory, '../..'));
const detail = Number(afterBake ? 2.5 : (args[1] ?? 2.5));
try {
  if (!(Number.isFinite(detail) && detail > 0)) throw new Error('Detail must be a positive number.');
  const indexFile = path.join(root, 'models', 'lighting.json');
  const initial = await readFile(indexFile);
  const index = JSON.parse(initial);
  if (index.version !== 1) throw new Error('Unsupported Stratum lighting index.');
  if (!index.surroundings?.length) {
    console.log('No baked landscape in ' + root + '. Use Export + Bake Lighting in Blender when ready.');
  } else {
    ensureDependencies();
    const {build} = await import('./optimize.mjs');
    await build(root, detail, initial);
  }
} catch (error) { console.error(error); process.exitCode = 1; }
