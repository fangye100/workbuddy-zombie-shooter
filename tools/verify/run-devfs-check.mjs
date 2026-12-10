import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

// Resolve the shared TS contracts with the same aliases as the editor host.
const result = await build({ entryPoints: ['tools/verify/devfs-write.mjs'], bundle: true,
  platform: 'node', format: 'esm', tsconfig: 'tsconfig.check.json', write: false });
const child = spawnSync(process.execPath, ['--input-type=module'], {
  input: result.outputFiles[0].contents, stdio: ['pipe', 'inherit', 'inherit'],
});
if (child.error) throw child.error;
process.exitCode = child.status ?? 1;
