/**
 * Everything is stored locally on the device, inside the app's private documents folder:
 *
 *   <documents>/prep-planner/data.json      ← all subjects, tasks, sessions, resources, settings
 *   <documents>/prep-planner/data.bak.json  ← previous good copy (used if data.json gets corrupted)
 *   <documents>/prep-planner/files/…        ← PDFs / images / notes attached to resources
 *
 * No server, no account — data never leaves the phone unless the user exports it.
 */
import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';

const root = new Directory(Paths.document, 'prep-planner');
const filesDir = new Directory(root, 'files');
const dataFile = new File(root, 'data.json');
const backupFile = new File(root, 'data.bak.json');

function ensureDirs() {
  if (!root.exists) root.create({ intermediates: true, idempotent: true });
  if (!filesDir.exists) filesDir.create({ intermediates: true, idempotent: true });
}

/* ---------------- App data (JSON file) ---------------- */

export async function loadData<T>(): Promise<T | null> {
  ensureDirs();
  for (const f of [dataFile, backupFile]) {
    if (!f.exists) continue;
    try {
      return JSON.parse(await f.text()) as T;
    } catch (e) {
      console.warn(`Could not read ${f.name}, trying backup`, e);
    }
  }
  return null;
}

let writing: Promise<void> = Promise.resolve();

/** Writes are serialized so two quick saves never interleave. */
export function saveData(data: unknown): Promise<void> {
  const json = JSON.stringify(data);
  writing = writing.then(async () => {
    try {
      ensureDirs();
      if (dataFile.exists) {
        if (backupFile.exists) backupFile.delete();
        dataFile.copySync(backupFile);
      }
      await dataFile.write(json);
    } catch (e) {
      console.warn('Saving data failed', e);
    }
  });
  return writing;
}

/** Share the whole data file (e.g. to WhatsApp / Drive) as a backup. */
export async function exportData() {
  await writing;
  if (!dataFile.exists) return false;
  const copy = new File(Paths.cache, `prep-planner-backup-${Date.now()}.json`);
  dataFile.copySync(copy);
  if (!(await Sharing.isAvailableAsync())) return false;
  await Sharing.shareAsync(copy.uri, { mimeType: 'application/json', dialogTitle: 'Save your planner backup' });
  return true;
}

/** Let the user pick a previously exported backup file. Returns parsed data or null. */
export async function pickBackup<T>(): Promise<T | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: ['application/json', '*/*'], copyToCacheDirectory: true });
  if (res.canceled || !res.assets?.[0]) return null;
  const text = await new File(res.assets[0].uri).text();
  return JSON.parse(text) as T;
}

/* ---------------- Attachments ---------------- */

export interface StoredFile {
  fileName: string; // name inside files/ (unique)
  originalName: string;
  mimeType?: string;
  size?: number;
}

/** Opens the system picker and copies the chosen file into the app's own storage. */
export async function pickAndStoreFile(): Promise<StoredFile | null> {
  const res = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true, multiple: false });
  if (res.canceled || !res.assets?.[0]) return null;
  const asset = res.assets[0];
  ensureDirs();
  const safe = asset.name.replace(/[^\w.\-]+/g, '_');
  const fileName = `${Date.now().toString(36)}_${safe}`;
  const src = new File(asset.uri);
  const dest = new File(filesDir, fileName);
  src.copySync(dest);
  try {
    src.delete(); // remove the temporary cache copy
  } catch {}
  return { fileName, originalName: asset.name, mimeType: resolveMimeType(fileName, asset.mimeType ?? undefined), size: asset.size ?? dest.size ?? undefined };
}

export const storedFile = (fileName: string) => new File(filesDir, fileName);

export function deleteStoredFile(fileName?: string) {
  if (!fileName) return;
  try {
    const f = storedFile(fileName);
    if (f.exists) f.delete();
  } catch (e) {
    console.warn('delete file failed', e);
  }
}

const MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  heic: 'image/heic',
  txt: 'text/plain',
  md: 'text/markdown',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** The picker doesn't always report a type (or reports a generic one), so fall back to the extension. */
export function resolveMimeType(fileName: string, mimeType?: string) {
  if (mimeType && mimeType !== 'application/octet-stream') return mimeType;
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? mimeType;
}

const UTI_BY_MIME: Record<string, string> = {
  'application/pdf': 'com.adobe.pdf',
  'image/png': 'public.png',
  'image/jpeg': 'public.jpeg',
  'text/plain': 'public.plain-text',
};

function existingFile(fileName: string) {
  const f = storedFile(fileName);
  if (!f.exists) throw new Error('This file is missing from the device. Edit the resource and attach it again.');
  return f;
}

/** Hands the file to another app via the system share sheet ("Open in Files / Books / Drive / ChatGPT…"). */
export async function shareStoredFile(fileName: string, mimeType?: string, title?: string) {
  const f = existingFile(fileName);
  if (!(await Sharing.isAvailableAsync())) throw new Error('Sharing is not available on this device.');
  const type = resolveMimeType(fileName, mimeType);
  await Sharing.shareAsync(f.uri, {
    mimeType: type,
    UTI: type ? UTI_BY_MIME[type] : undefined,
    dialogTitle: title ? `Open “${title}” with…` : 'Open with…',
  });
}

/**
 * Opens a stored file in the system viewer: Quick Look on iOS, the user's default viewer (ACTION_VIEW) on Android.
 * Falls back to the share sheet, and only throws when every route failed, with the real reasons attached.
 */
export async function openStoredFile(fileName: string, mimeType?: string, title?: string) {
  const f = existingFile(fileName);
  const type = resolveMimeType(fileName, mimeType);
  const errors: string[] = [];
  try {
    if (await f.canPreview({ mimeType: type })) {
      await f.preview({ mimeType: type, title });
      return;
    }
    errors.push('No app on this device can preview this file type.');
  } catch (e: any) {
    errors.push(e?.message ?? String(e));
  }
  try {
    await shareStoredFile(fileName, type, title);
  } catch (e: any) {
    errors.push(e?.message ?? String(e));
    throw new Error(errors.join('\n'));
  }
}

export function storageUsage() {
  ensureDirs();
  let bytes = 0;
  let count = 0;
  for (const item of filesDir.list()) {
    if (item instanceof File) {
      bytes += item.size ?? 0;
      count++;
    }
  }
  return { bytes, count, dataBytes: dataFile.exists ? dataFile.size ?? 0 : 0 };
}

export const formatBytes = (b: number) =>
  b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
