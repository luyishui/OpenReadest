import { copyFileSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sourceDir = path.join(appRoot, 'src-tauri', 'icons', 'ios');
const targetDir = path.join(
  appRoot,
  'src-tauri',
  'gen',
  'apple',
  'Assets.xcassets',
  'AppIcon.appiconset',
);

if (!existsSync(sourceDir)) {
  throw new Error(`iOS icon source directory not found: ${sourceDir}`);
}

if (!existsSync(targetDir)) {
  throw new Error(
    `iOS icon target directory not found: ${targetDir}. Run "pnpm tauri ios init" first.`,
  );
}

const contentsPath = path.join(targetDir, 'Contents.json');
if (!existsSync(contentsPath)) {
  throw new Error(`iOS icon Contents.json not found: ${contentsPath}`);
}

const contents = JSON.parse(readFileSync(contentsPath, 'utf8'));
const expectedFiles = new Set(
  (contents.images ?? []).map((image) => image.filename).filter(Boolean),
);
const sourceFiles = readdirSync(sourceDir)
  .filter((file) => file.endsWith('.png'))
  .sort();

if (sourceFiles.length === 0) {
  throw new Error(`No PNG icons found in ${sourceDir}`);
}

const missingFiles = [...expectedFiles].filter((file) => !sourceFiles.includes(file));
if (missingFiles.length > 0) {
  throw new Error(
    `AppIcon.appiconset references icons that are missing from ${sourceDir}: ${missingFiles.join(', ')}`,
  );
}

const hashFile = (filePath) =>
  createHash('sha256').update(readFileSync(filePath)).digest('hex');

for (const file of sourceFiles) {
  copyFileSync(path.join(sourceDir, file), path.join(targetDir, file));
}

for (const file of sourceFiles) {
  const sourceHash = hashFile(path.join(sourceDir, file));
  const targetHash = hashFile(path.join(targetDir, file));
  if (sourceHash !== targetHash) {
    throw new Error(`iOS icon verification failed: ${file}`);
  }
}

console.log(
  `Synced and verified ${sourceFiles.length} OpenReadest icons in ${targetDir}`,
);
