import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

async function readDocument(filePath, validate) {
  let contents;
  try {
    contents = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { missing: true };
    throw error;
  }

  try {
    const document = JSON.parse(contents);
    if (!validate(document)) throw new Error('The data has an unsupported or invalid structure.');
    return { document };
  } catch (error) {
    return { error };
  }
}

export async function createAtomicJsonStore(filePath, initialDocument, validate) {
  const absolutePath = path.resolve(filePath);
  const backupPath = `${absolutePath}.bak`;
  await fs.mkdir(path.dirname(absolutePath), { recursive: true });

  const primary = await readDocument(absolutePath, validate);
  let document;
  let primaryIsValid = Boolean(primary.document);
  let warning = null;

  if (primary.document) {
    document = primary.document;
  } else {
    const backup = await readDocument(backupPath, validate);
    if (backup.document) {
      document = backup.document;
      warning = `Recovered ${path.basename(absolutePath)} from its last-known-good backup.`;
    } else if (primary.missing && backup.missing) {
      document = clone(initialDocument);
    } else {
      const source = primary.error ? absolutePath : backupPath;
      const cause = primary.error ?? backup.error;
      throw new Error(`Persistent data is corrupt (${path.basename(source)}): ${cause.message}`);
    }
  }

  let writeQueue = Promise.resolve();
  let recoveredFromBackup = !primaryIsValid && Boolean(warning);

  async function persist(nextDocument) {
    const temporaryPath = `${absolutePath}.${randomUUID()}.tmp`;
    const backupTemporaryPath = `${backupPath}.${randomUUID()}.tmp`;
    let handle;
    try {
      if (primaryIsValid && !recoveredFromBackup) {
        await fs.copyFile(absolutePath, backupTemporaryPath);
        await fs.rename(backupTemporaryPath, backupPath);
      }
      handle = await fs.open(temporaryPath, 'wx');
      await handle.writeFile(`${JSON.stringify(nextDocument, null, 2)}\n`, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;
      await fs.rename(temporaryPath, absolutePath);
      primaryIsValid = true;
      recoveredFromBackup = false;
    } catch (error) {
      if (handle) await handle.close();
      await fs.rm(temporaryPath, { force: true });
      await fs.rm(backupTemporaryPath, { force: true });
      throw error;
    }
  }

  return {
    get warning() {
      return warning;
    },
    async snapshot() {
      await writeQueue;
      return clone(document);
    },
    async update(mutator, { discardBackup = false } = {}) {
      const operation = writeQueue.then(async () => {
        const nextDocument = clone(document);
        const result = await mutator(nextDocument);
        if (result === false) return false;
        if (!validate(nextDocument)) throw new Error('The updated persistent data is invalid.');
        await persist(nextDocument);
        document = nextDocument;
        if (discardBackup) {
          await fs.rm(backupPath, { force: true });
          warning = null;
        }
        return result;
      });
      writeQueue = operation.catch(() => {});
      return operation;
    },
  };
}
