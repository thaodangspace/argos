/**
 * OS-released exclusive Argos v2 home lock (Phase 4 proven mechanism: process-held `fcntl`
 * record lock via the packaged native addon). The lock descriptor is opened with `O_NOFOLLOW`,
 * marked FD_CLOEXEC, validated by descriptor metadata before any mode repair, and held by the
 * owning daemon process until storage is closed; the kernel releases it when the process exits,
 * including SIGKILL. Closing any other descriptor for the same inode in the same process would
 * release the record lock, so this module is the only code that opens the lock file and it keeps
 * a same-process inode/path ownership guard that refuses a re-attempt before a second open/close
 * could drop the existing lock. Another process attempting the same lock sees the kernel lock.
 */

import { closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync, type Stats } from "node:fs";
import { constants as osConstants } from "node:os";

import { ArgosV2Error } from "../errors.js";
import { loadV2NativeAddon } from "./isolation.js";

export const V2_DAEMON_LOCK_MECHANISM = "fcntl" as const;

type FsConstants = { readonly O_NOFOLLOW?: number; readonly O_CLOEXEC?: number };
const NO_FOLLOW = (constants as FsConstants).O_NOFOLLOW ?? 0;
const CLOEXEC = (constants as FsConstants).O_CLOEXEC ?? 0;

export interface DaemonLock {
  readonly path: string;
  readonly pid: number;
  readonly mechanism: typeof V2_DAEMON_LOCK_MECHANISM;
  release(): Promise<void>;
}

export type DaemonLockResult =
  | { readonly kind: "acquired"; readonly lock: DaemonLock }
  | { readonly kind: "busy"; readonly message: string }
  | { readonly kind: "unavailable"; readonly code: "lock_unavailable"; readonly message: string };

/** Same-process descriptor ownership: closing a duplicate fd would release the process lock. */
const heldLockIdentities = new Map<string, { readonly path: string; readonly dev: number; readonly ino: number }>();
const heldLockPaths = new Map<string, string>();

function lockIdentityOf(info: Pick<Stats, "dev" | "ino">): string {
  return `${String(info.dev)}:${String(info.ino)}`;
}

function isBusyErrno(errno: number): boolean {
  return (
    errno === (osConstants.errno.EAGAIN ?? 11) ||
    errno === (osConstants.errno.EWOULDBLOCK ?? 11) ||
    errno === (osConstants.errno.EACCES ?? 13)
  );
}

function errnoLabel(errno: number): string {
  if (isBusyErrno(errno)) return "EAGAIN";
  return `ERRNO:${String(errno)}`;
}

function unavailable(message: string): Extract<DaemonLockResult, { readonly kind: "unavailable" }> {
  return { kind: "unavailable", code: "lock_unavailable", message };
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
}

function validateLockDescriptor(
  info: Stats,
  expectedUid: number | undefined,
): Extract<DaemonLockResult, { readonly kind: "unavailable" }> | undefined {
  if (!info.isFile()) {
    return unavailable("the home lock must be a regular file");
  }
  if (info.nlink !== 1) {
    return unavailable("the home lock must be a single-link regular file");
  }
  if (expectedUid !== undefined && info.uid !== expectedUid) {
    return unavailable("the home lock is not owned by the current operator");
  }
  return undefined;
}

/**
 * Open the home lock file (0600) and try the exclusive `fcntl` write lock once. A busy result
 * means another live process owns the home; an unavailable result fails closed. Ownership, type
 * and link checks happen on the no-follow descriptor before any mode repair, and a second
 * same-process attempt is refused before it can open/close a duplicate descriptor of the locked
 * inode.
 */
export async function tryAcquireDaemonLock(
  lockPath: string,
  options: { readonly expectedUid?: number } = {},
): Promise<DaemonLockResult> {
  let addon: ReturnType<typeof loadV2NativeAddon>;
  try {
    addon = loadV2NativeAddon();
  } catch (error) {
    const detail = error instanceof ArgosV2Error ? error.message : "the native lock addon is unavailable";
    return unavailable(`the native lock addon is unavailable: ${detail.slice(0, 200)}`);
  }
  if (heldLockPaths.has(lockPath)) {
    return { kind: "busy", message: "the v2 home lock is already held by this process" };
  }
  try {
    const existing = lstatSync(lockPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      return unavailable("the home lock path exists but is not a regular file");
    }
    if (heldLockIdentities.has(lockIdentityOf(existing))) {
      return { kind: "busy", message: "the v2 home lock is already held by this process" };
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return unavailable("the home lock path is not accessible");
    }
  }
  let fd: number | undefined;
  try {
    const openedFd = openSync(
      lockPath,
      constants.O_RDWR | constants.O_CREAT | NO_FOLLOW | CLOEXEC,
      0o600,
    );
    fd = openedFd;
    const info = fstatSync(openedFd);
    const identity = lockIdentityOf(info);
    if (heldLockIdentities.has(identity)) {
      // Never close a duplicate descriptor of an inode this process already locked: close(2)
      // would release the process's record lock. The pre-open guard normally prevents this.
      return { kind: "busy", message: "the v2 home lock is already held by this process" };
    }
    if (heldLockPaths.has(lockPath)) {
      closeQuietly(openedFd);
      fd = undefined;
      return { kind: "busy", message: "the v2 home lock is already held by this process" };
    }
    const invalid = validateLockDescriptor(info, options.expectedUid);
    if (invalid !== undefined) {
      closeQuietly(openedFd);
      fd = undefined;
      return invalid;
    }
    if ((info.mode & 0o777) !== 0o600) {
      fchmodSync(openedFd, 0o600);
      const after = fstatSync(openedFd);
      const afterInvalid = validateLockDescriptor(after, options.expectedUid);
      if (afterInvalid !== undefined) {
        closeQuietly(openedFd);
        fd = undefined;
        return afterInvalid;
      }
      if ((after.mode & 0o777) !== 0o600) {
        closeQuietly(openedFd);
        fd = undefined;
        return unavailable("the home lock must be private mode 0600");
      }
    }
    const errno = addon.lockFcntl(openedFd);
    if (errno !== 0) {
      closeQuietly(openedFd);
      fd = undefined;
      if (isBusyErrno(errno)) {
        return { kind: "busy", message: `the v2 home lock is held (${errnoLabel(errno)})` };
      }
      return unavailable(`native fcntl lock failed (${errnoLabel(errno)})`);
    }
    heldLockPaths.set(lockPath, identity);
    heldLockIdentities.set(identity, { path: lockPath, dev: info.dev, ino: info.ino });
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      try {
        addon.unlockFcntl(openedFd);
      } catch {
        // Closing the descriptor releases the lock regardless.
      }
      closeQuietly(openedFd);
      if (heldLockPaths.get(lockPath) === identity) heldLockPaths.delete(lockPath);
      heldLockIdentities.delete(identity);
    };
    return {
      kind: "acquired",
      lock: { path: lockPath, pid: process.pid, mechanism: V2_DAEMON_LOCK_MECHANISM, release },
    };
  } catch (error) {
    if (fd !== undefined) closeQuietly(fd);
    return unavailable(
      `the home lock could not be opened: ${(error as NodeJS.ErrnoException).code ?? "error"}`,
    );
  }
}
