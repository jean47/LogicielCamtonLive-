import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { inflateRawSync } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BUILD = 'autobuild-2026-11-19-12-39';
const BASE = `https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/${BUILD}`;
const SOURCE_COMMIT = 'g8c7ef49002';

// Un binaire par plateforme, même version et même recette. Le Windows est une build
// partagée (DLL à côté de ffmpeg.exe), le Linux une build statique (un seul fichier),
// d'où les deux modes d'extraction.
const TARGETS = {
  win32: {
    folder: 'win-x64',
    asset: `ffmpeg-n9.0.2-58-${SOURCE_COMMIT}-win64-lgpl-shared-9.0.zip`,
    sha256: '1fdb837def412ad7cc019874b6310156f40179bd30df58d041a82413f800a331',
    archive: 'zip',
    binary: 'ffmpeg.exe',
    shared: true,
    description: 'Windows x86_64 LGPL shared build',
    encoder: 'h264_mf (Windows Media Foundation)',
  },
  linux: {
    folder: 'linux-x64',
    asset: `ffmpeg-n9.0.2-58-${SOURCE_COMMIT}-linux64-lgpl-9.0.tar.xz`,
    sha256: '5526d3850eaee95e2c9ccfdf99895a85d0dab172fb441f9e68f22b7e5758d8a6',
    archive: 'tar.xz',
    binary: 'ffmpeg',
    shared: false,
    description: 'Linux x86_64 LGPL static build',
    encoder: 'libx264 (build LGPL : vérifié au démarrage)',
  },
};

const target = TARGETS[process.platform];
if (!target) {
  console.error(`Préparation FFmpeg impossible : aucune build prévue pour ${process.platform}.`);
  process.exit(1);
}

const URL = `${BASE}/${target.asset}`;
const DESTINATION = path.join(ROOT, 'vendor', 'ffmpeg', target.folder);
const ARCHIVE = path.join(tmpdir(), target.asset);
const INFO = `Camton Live uses FFmpeg n9.0.2-58-${SOURCE_COMMIT}, ${target.description}.
Asset: ${URL}
SHA-256: ${target.sha256}
FFmpeg source: https://github.com/FFmpeg/FFmpeg/tree/${SOURCE_COMMIT}
Build recipes: https://github.com/FFmpeg-Builds/FFmpeg-Builds/tree/7f2a6b1050d302144de8366afa37a75e46f326aa
Encoder selected by Camton Live: ${target.encoder}, plus FFmpeg native AAC.
The separately distributed FFmpeg components are covered by their own license; see LICENSE.txt and ThirdPartyNotices.txt.
`;

async function hashFile(file) {
  const hash = createHash('sha256');
  const bytes = await readFile(file);
  hash.update(bytes);
  return hash.digest('hex');
}

function findEndOfCentralDirectory(buffer) {
  const stop = Math.max(0, buffer.length - 66_000);
  for (let offset = buffer.length - 22; offset >= stop; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) return offset;
  }
  throw new Error('Archive ZIP invalide : fin du répertoire introuvable.');
}

// Extraction ZIP en Node pur : aucun `unzip` système requis, sur Windows comme sur Linux.
async function extractZip(archive, destination) {
  const buffer = await readFile(archive);
  const end = findEndOfCentralDirectory(buffer);
  const entries = buffer.readUInt16LE(end + 10);
  const root = path.resolve(destination) + path.sep;
  let cursor = buffer.readUInt32LE(end + 16);

  for (let index = 0; index < entries; index += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) throw new Error('Archive ZIP invalide : entrée inattendue.');
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLength);
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue;

    const targetPath = path.resolve(destination, name);
    if (!targetPath.startsWith(root)) throw new Error(`Chemin ZIP inattendu : ${name}`);
    const dataStart = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
    const data = buffer.subarray(dataStart, dataStart + compressedSize);
    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, method === 0 ? data : inflateRawSync(data));
  }
}

// tar.xz : `tar` est présent sur Linux et macOS, contrairement à Windows où l'on
// garde l'extraction ZIP en Node pur.
function extractTarXz(archive, destination) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xJf', archive, '-C', destination], { stdio: 'ignore' });
    child.once('error', (error) => reject(new Error(`Extraction tar impossible : ${error.message}`)));
    child.once('exit', (code) => (code === 0
      ? resolve()
      : reject(new Error(`Extraction tar impossible (code ${code}). Vérifie que xz est installé.`))));
  });
}

async function findBundle(stage) {
  for (const entry of await readdir(stage, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(stage, entry.name);
    try {
      await access(path.join(candidate, 'bin', target.binary));
      return candidate;
    } catch {
      // Continue until the top-level FFmpeg folder is found.
    }
  }
  return null;
}

async function main() {
  try {
    await access(path.join(DESTINATION, 'bin', target.binary));
    const existingInfo = await readFile(path.join(DESTINATION, 'BUILD-INFO.txt'), 'utf8');
    if (existingInfo.includes(target.sha256)) {
      console.log(`FFmpeg ${target.folder} est déjà présent et correspond au build épinglé.`);
      return;
    }
  } catch {
    // Download and replace a missing or different build.
  }

  console.log(`Téléchargement de ${target.asset}…`);
  const response = await fetch(URL, { redirect: 'follow' });
  if (!response.ok || !response.body) throw new Error(`Téléchargement FFmpeg impossible (HTTP ${response.status}).`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(ARCHIVE));
  const actualHash = await hashFile(ARCHIVE);
  if (actualHash !== target.sha256) {
    await rm(ARCHIVE, { force: true });
    throw new Error(`Checksum FFmpeg incorrect : ${actualHash}`);
  }

  const stage = await mkdtemp(path.join(tmpdir(), 'camton-live-ffmpeg-'));
  try {
    if (target.archive === 'zip') await extractZip(ARCHIVE, stage);
    else await extractTarXz(ARCHIVE, stage);

    const bundle = await findBundle(stage);
    if (!bundle) throw new Error(`L’archive FFmpeg ne contient pas ${target.binary} au chemin attendu.`);

    const sourceBin = path.join(bundle, 'bin');
    const targetBin = path.join(DESTINATION, 'bin');
    await rm(DESTINATION, { recursive: true, force: true });
    await mkdir(targetBin, { recursive: true });

    let copied = 0;
    let dllCount = 0;
    for (const entry of await readdir(sourceBin, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const lower = entry.name.toLowerCase();
      if (lower === target.binary.toLowerCase() || (target.shared && lower.endsWith('.dll'))) {
        const destinationFile = path.join(targetBin, entry.name);
        await copyFile(path.join(sourceBin, entry.name), destinationFile);
        if (!target.shared) await chmod(destinationFile, 0o755);
        copied += 1;
        if (lower.endsWith('.dll')) dllCount += 1;
      }
    }
    if (!copied || (target.shared && dllCount < 5)) throw new Error('L’archive FFmpeg est incomplète.');
    await copyFile(path.join(bundle, 'LICENSE.txt'), path.join(DESTINATION, 'LICENSE.txt'));
    await writeFile(path.join(DESTINATION, 'BUILD-INFO.txt'), INFO, 'utf8');

    console.log(`FFmpeg ${target.folder} vérifié et préparé : ${copied} fichier(s) binaire(s).`);
  } finally {
    await rm(stage, { recursive: true, force: true });
    await rm(ARCHIVE, { force: true });
  }
}

main().catch((error) => {
  console.error(`Préparation FFmpeg impossible : ${error.message}`);
  process.exitCode = 1;
});
