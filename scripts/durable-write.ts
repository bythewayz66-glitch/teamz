/**
 * Durable file writes — Jesse's lossless-work bylaw (Dec 17, 2026).
 *
 * A plain `writeFileSync(tmp); renameSync(tmp, path)` is atomic against a
 * process kill (readers see the old file or the new one, never a torn
 * one), but it is NOT durable against power loss / OS crash: the renamed
 * file's bytes and the directory entry itself may still live only in the
 * page cache, so after a crash the state file can come back empty, stale,
 * or missing entirely. Work that was checkpointed would be silently lost.
 *
 * `writeFileDurableSync` closes that window:
 *   1. write to a UNIQUE temp file in the same directory (pid + counter +
 *      random — the old fixed `${path}.tmp` name collided across the
 *      runner, the agent endpoint, and the loop driver, which all write
 *      state.json; two writers truncating one tmp file can rename each
 *      other's half-written bytes into place),
 *   2. fsync the temp file (bytes on disk before the rename),
 *   3. rename over the target (atomic),
 *   4. fsync the containing directory (the rename itself on disk).
 * On any failure the temp file is removed and the error propagates — a
 * checkpoint that did not land must be visible to the caller, never
 * silently swallowed here.
 */

import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

let tmpCounter = 0;

function fsyncDirSync(dir: string): void {
  // Directory fsync is what makes the rename durable. Some filesystems
  // refuse it (EINVAL/ENOTSUP on exotic mounts); the file fsync + rename
  // already landed, so only those two codes are tolerated — anything else
  // (EIO, ENOSPC surfacing late) is a real durability failure and throws.
  let fd: number;
  try {
    fd = openSync(dir, 'r');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EINVAL' || code === 'ENOTSUP' || code === 'EISDIR') return;
    throw err;
  }
  try {
    fsyncSync(fd);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOTSUP') throw err;
  } finally {
    closeSync(fd);
  }
}

/** Atomically and durably replace `path` with `data` (temp + fsync + rename + dir fsync). */
export function writeFileDurableSync(path: string, data: string): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  tmpCounter += 1;
  const tmp = `${path}.tmp-${process.pid}-${tmpCounter}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, data, null, 'utf-8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Temp already gone (renamed or never created) — the original error stands.
    }
    throw err;
  }
  fsyncDirSync(dir);
}

/**
 * Append one line and fsync before returning, so an acknowledged record
 * (a rate-limit event with the retained prompt, a telemetry line) survives
 * power loss, not just process exit.
 */
export function appendFileDurableSync(path: string, line: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'a');
  try {
    writeSync(fd, line, null, 'utf-8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
