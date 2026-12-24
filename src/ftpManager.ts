import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";
import { Writable } from "stream";
import { Client, FileType, FTPContext, enterPassiveModeIPv6 } from "basic-ftp";
import { connectForPassiveTransfer } from "basic-ftp/dist/transfer";
import { minimatch } from "minimatch";
import { FtpSyncConfig, getPassword, configFilePath } from "./config";

export interface RemoteEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  modifiedAt?: Date; // only with MLSD (precise, UTC)
  rawModifiedAt: string; // as the listing gives it, whatever the format
}

// What we know of a file at the moment local and remote were last in
// sync (after our own upload/download, or a scan that found them equal).
export interface FileSyncState {
  remoteMtime?: number; // server mtime (ms, MDTM/MLSD); undefined = unknown/absent
  listSig?: string; // "size|rawModifiedAt" in the directory listing
  localMtime?: number; // undefined = no local copy at that time
  localSize?: number;
  // Content hash at that time (files up to MAX_CONTENT_COMPARE_BYTES): a
  // file rewritten with identical content (formatter, git, a tool that
  // touches it) is not a change.
  localSha1?: string;
  // "Mark as synced" on a server-only file: don't list it again unless it
  // changes on the server.
  dismissed?: boolean;
}

// A file that differs between local and server, for the sync view.
export interface SyncEntry {
  folder: vscode.WorkspaceFolder;
  localPath: string;
  remotePath: string;
  relativePath: string;
  kind: "local" | "remote" | "conflict";
  // No sync history for this file: the direction was guessed from dates.
  guessed?: boolean;
  localMissing?: boolean;
  remoteMissing?: boolean;
}

function listSig(entry: RemoteEntry): string {
  return `${entry.size}|${entry.rawModifiedAt}`;
}

interface QueuedUpload {
  localPath: string;
  remotePath: string;
  // Skip the conflict check — set when the user chose "Upload anyway".
  force?: boolean;
}

// A file a manual upload skipped because it changed on the server.
export interface UploadConflict {
  localPath: string;
  remotePath: string;
  relativePath: string;
  remoteDate?: Date;
}

// State of a local file at a given moment, to check later whether the
// server still holds exactly that content.
interface LocalSnapshot {
  mtimeMs: number;
  size: number;
  sha1?: string; // undefined when too big to be worth comparing
}

const MAX_CONTENT_COMPARE_BYTES = 10 * 1024 * 1024;

// A disk event for a file with no local reference only counts if the file
// was really written around that time (its mtime is recent).
const RECENT_WRITE_MS = 10_000;

function sha1OfFile(localPath: string, size: number): string | undefined {
  return size <= MAX_CONTENT_COMPARE_BYTES
    ? crypto.createHash("sha1").update(fs.readFileSync(localPath)).digest("hex")
    : undefined;
}

function snapshotFile(localPath: string): LocalSnapshot {
  const stat = fs.statSync(localPath);
  return { mtimeMs: stat.mtimeMs, size: stat.size, sha1: sha1OfFile(localPath, stat.size) };
}

// PASV, but the data connection always goes to the server we're already
// connected to, whatever IP the reply announces. basic-ftp 6 instead
// refuses a reply whose IP differs (FTP bounce protection), which also
// breaks servers behind NAT that announce their private IP and don't
// support EPSV — they worked with 5.x. Ignoring the announced IP keeps
// both: no bounce possible, NAT servers still work.
async function enterPassiveModeViaControlHost(ftp: FTPContext) {
  const res = await ftp.request("PASV");
  const match = res.message.match(/(?<![-\d])[-\d]+,[-\d]+,[-\d]+,[-\d]+,([-\d]+),([-\d]+)/);
  if (!match) throw new Error(`Can't parse response to 'PASV': ${res.message}`);
  const port = parseInt(match[1], 10) * 256 + parseInt(match[2], 10);
  const host = ftp.socket.remoteAddress?.replace(/^::ffff:/i, "");
  if (!host) throw new Error("Control socket is disconnected, can't get remote address.");
  await connectForPassiveTransfer(host, port, ftp);
  return res;
}

// Same selection as basic-ftp's own: try each mode once, keep the first
// that works for the rest of the session.
function firstWorkingTransferMode(client: Client) {
  const candidates = [enterPassiveModeIPv6, enterPassiveModeViaControlHost];
  return async (ftp: FTPContext) => {
    let lastError: unknown;
    for (const candidate of candidates) {
      try {
        const res = await candidate(ftp);
        client.prepareTransfer = candidate;
        return res;
      } catch (err) {
        lastError = err;
      }
    }
    throw new Error(
      `None of the available transfer strategies work. Last error response was '${lastError}'.`
    );
  };
}

export class OperationCancelledError extends Error {
  constructor() {
    super("Operation cancelled");
    this.name = "OperationCancelledError";
  }
}

export class FtpManager {
  private client: Client | null = null;
  private connecting: Promise<void> | null = null;
  private queue: QueuedUpload[] = [];
  private processing = false;
  private statusBar: vscode.StatusBarItem;

  // Estimated offset (server time - local time), in ms. Calibrated on
  // every upload by comparing Date.now() to the MDTM date the server
  // reports for the file we just sent. Avoids assuming both clocks are
  // in sync (often untrue in practice).
  private clockSkewMs: number | null = null;

  // Per remote path: the file's state when local and remote were last in
  // sync (see FileSyncState). An upload conflict is then simply "the
  // remote mtime changed since", a server-vs-server comparison that needs
  // no clock skew guessing; a pending local change is "the local mtime or
  // size changed since". Persisted in workspaceState (keyed by server) so
  // it survives restarts.
  private syncStates: Map<string, FileSyncState> | null = null;
  private syncStorageKey = "";
  private persistTimer: NodeJS.Timeout | undefined;

  // Fired with the local path after every upload/download, so the sync
  // view can drop files that are now in sync.
  private readonly syncedEmitter = new vscode.EventEmitter<string>();
  readonly onDidSyncFile = this.syncedEmitter.event;

  // Fired when an upload on save is skipped (conflict) or fails, so the
  // file shows up in the sync view instead of being forgotten.
  private readonly unsyncedEmitter = new vscode.EventEmitter<SyncEntry>();
  readonly onDidLeaveUnsynced = this.unsyncedEmitter.event;

  private unsyncedEntry(item: QueuedUpload, kind: SyncEntry["kind"]): SyncEntry {
    return {
      folder: this.workspaceFolder,
      localPath: item.localPath,
      remotePath: item.remotePath,
      relativePath:
        this.trackedRelativePath(item.localPath) ?? path.basename(item.localPath),
      kind,
    };
  }

  // Local file state (mtime + content hash) just BEFORE a save overwrote
  // it — saving bumps the mtime to "now", which would make the local file
  // always look newer than the server. Only taken for files with no
  // remembered remote mtime. The earliest snapshot is kept until the file
  // is actually uploaded, so saving again after a skipped (conflicting)
  // upload doesn't hide the conflict.
  private localBaselines = new Map<string, LocalSnapshot>();

  // Single chain through which ALL FTP commands go (upload, list,
  // download, delete...). basic-ftp only supports one command at a time
  // on a connection — without this, browsing the remote view while a
  // download is running crashes the client ("task while another one is
  // still running").
  private taskChain: Promise<unknown> = Promise.resolve();

  private exec<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const run = () => this.execWithRetry(fn);
    const result = this.taskChain.then(run, run);
    this.taskChain = result.catch(() => undefined);
    return result;
  }

  // Centralized retry + reconnect: covers ALL commands (list, download,
  // delete, upload), not just file downloads — an ECONNRESET can happen
  // on any command, including a LIST while browsing a large tree.
  private async execWithRetry<T>(
    fn: (client: Client) => Promise<T>,
    attempt = 1
  ): Promise<T> {
    try {
      const client = await this.ensureConnected();
      return await fn(client);
    } catch (err) {
      const retryable = this.isRetryableError(err);
      if (!retryable || attempt >= 3) {
        throw err;
      }

      // Force a clean reconnect before retrying — the basic-ftp client
      // doesn't always recover on its own from an ECONNRESET.
      this.client?.close();
      this.client = null;
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      return this.execWithRetry(fn, attempt + 1);
    }
  }

  private isRetryableError(err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    return /ECONNRESET|ETIMEDOUT|EPIPE|socket|closed/i.test(message);
  }

  constructor(
    private context: vscode.ExtensionContext,
    private workspaceFolder: vscode.WorkspaceFolder,
    private config: FtpSyncConfig,
    private onUploadComplete?: () => void
  ) {
    this.statusBar = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBar.text = "$(cloud) FTP";
    this.statusBar.show();
  }

  updateConfig(config: FtpSyncConfig) {
    this.config = config;
  }

  private serverKey(): string {
    return `${this.config.user}@${this.config.host}:${this.config.port}`;
  }

  private states(): Map<string, FileSyncState> {
    const key = `ftpUpload.syncState:${this.serverKey()}`;
    if (this.syncStates && this.syncStorageKey === key) {
      return this.syncStates;
    }
    // Server changed in the config: save the previous server's entries first.
    if (this.syncStates) this.flushSyncStates();

    let stored = this.context.workspaceState.get<Record<string, FileSyncState>>(key);
    if (!stored) {
      // 0.5.0 only remembered the remote mtime.
      const legacy = this.context.workspaceState.get<Record<string, number>>(
        `ftpUpload.syncedRemoteMtimes:${this.serverKey()}`,
        {}
      );
      stored = Object.fromEntries(
        Object.entries(legacy).map(([p, ms]) => [p, { remoteMtime: ms }])
      );
    }
    this.syncStates = new Map(Object.entries(stored));
    this.syncStorageKey = key;
    return this.syncStates;
  }

  private getState(remotePath: string): FileSyncState | undefined {
    return this.states().get(path.posix.normalize(remotePath));
  }

  // undefined = forget (unknown state, fall back to the local baseline).
  private setState(remotePath: string, state: FileSyncState | undefined) {
    const map = this.states();
    const key = path.posix.normalize(remotePath);
    if (state === undefined) {
      if (!map.delete(key)) return;
    } else {
      map.set(key, state);
    }
    // Debounced: a folder upload would otherwise rewrite the whole map
    // once per file.
    this.persistTimer ??= setTimeout(() => this.flushSyncStates(), 1000);
  }

  // Records "local and remote are in sync now" for a file.
  private markInSync(
    localPath: string,
    remotePath: string,
    remote: { remoteMtime?: number; listSig?: string; dismissed?: boolean }
  ) {
    let local: fs.Stats | undefined;
    let localSha1: string | undefined;
    try {
      local = fs.statSync(localPath);
      localSha1 = sha1OfFile(localPath, local.size);
    } catch {
      // no local copy
    }
    this.setState(remotePath, {
      ...remote,
      localMtime: local?.mtimeMs,
      localSize: local?.size,
      localSha1,
    });
  }

  // Is the local file as it was at the last sync? Same mtime and size, or
  // same content when only the mtime moved (then the new mtime becomes the
  // reference, so the file isn't hashed again next time).
  private localUnchangedSince(
    localPath: string,
    stat: fs.Stats,
    remotePath: string,
    state: FileSyncState
  ): boolean {
    if (state.localMtime === undefined) return false;
    if (stat.mtimeMs === state.localMtime && stat.size === state.localSize) return true;
    if (stat.size !== state.localSize || state.localSha1 === undefined) return false;
    let same = false;
    try {
      same = sha1OfFile(localPath, stat.size) === state.localSha1;
    } catch {
      // unreadable right now: count it as changed
    }
    if (same) this.setState(remotePath, { ...state, localMtime: stat.mtimeMs });
    return same;
  }

  private flushSyncStates() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    if (!this.syncStates) return;
    void this.context.workspaceState.update(
      this.syncStorageKey,
      Object.fromEntries(this.syncStates)
    );
  }

  // Workspace-relative path with "/" separators, or null if the file is
  // outside the workspace folder or ignored.
  trackedRelativePath(localPath: string): string | null {
    const relative = path.relative(this.workspaceFolder.uri.fsPath, localPath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return null;
    }
    return this.isIgnored(relative) ? null : relative.split(path.sep).join("/");
  }

  remotePathFor(relativePath: string): string {
    return path.posix.join(this.config.remoteRoot, relativePath);
  }

  // Called from onWillSaveTextDocument, while the file on disk still has
  // its pre-save mtime and content.
  noteBeforeSave(localPath: string) {
    if (this.config.checkRemoteModifiedTime === false) return;
    if (this.localBaselines.has(localPath)) return;
    const relative = path.relative(this.workspaceFolder.uri.fsPath, localPath);
    if (this.isIgnored(relative)) return;

    // Remote mtime already remembered: the check won't need a baseline.
    const remotePath = path
      .join(this.config.remoteRoot, relative)
      .split(path.sep)
      .join("/");
    if (this.getState(remotePath)?.remoteMtime !== undefined) return;

    try {
      this.localBaselines.set(localPath, snapshotFile(localPath));
    } catch {
      // new file, not on disk yet — nothing to compare against
    }
  }

  private isIgnored(relativePath: string): boolean {
    const normalized = relativePath.split(path.sep).join("/");

    // The config file itself is NEVER uploaded, even if the user's
    // "ignore" pattern is misconfigured (e.g. ".vscode" instead of
    // ".vscode/**", which doesn't match files inside it).
    const configRelative = path
      .relative(this.workspaceFolder.uri.fsPath, configFilePath(this.workspaceFolder))
      .split(path.sep)
      .join("/");
    if (normalized === configRelative) {
      return true;
    }

    return this.config.ignore.some((pattern) =>
      minimatch(normalized, pattern)
    );
  }

  // Persistent connection — reconnects when needed rather than opening a
  // new connection for every upload.
  private async ensureConnected(): Promise<Client> {
    if (this.client && !this.client.closed) {
      return this.client;
    }

    if (this.connecting) {
      await this.connecting;
      if (this.client && !this.client.closed) {
        return this.client;
      }
    }

    this.connecting = (async () => {
      const password = await getPassword(this.context, this.workspaceFolder);
      if (!password) {
        throw new Error(vscode.l10n.t("FTP password not provided"));
      }

      const client = new Client();
      client.ftp.verbose = false;
      client.prepareTransfer = firstWorkingTransferMode(client);

      await client.access({
        host: this.config.host,
        port: this.config.port,
        user: this.config.user,
        password,
        secure: this.config.secure,
      });

      this.client = client;
    })();

    try {
      await this.connecting;
    } finally {
      this.connecting = null;
    }

    if (!this.client) {
      throw new Error(vscode.l10n.t("Could not connect to FTP server"));
    }
    return this.client;
  }

  // Entry point called from onDidSaveTextDocument. Queues rather than
  // uploading immediately, to absorb a burst "Save All".
  enqueueUpload(localPath: string) {
    const relative = path.relative(
      this.workspaceFolder.uri.fsPath,
      localPath
    );

    if (this.isIgnored(relative)) {
      return;
    }

    const remotePath = path
      .join(this.config.remoteRoot, relative)
      .split(path.sep)
      .join("/");

    this.queue.push({ localPath, remotePath });
    this.processQueue();
  }

  async syncAll(files: string[]) {
    for (const file of files) {
      this.enqueueUpload(file);
    }
  }

  private async processQueue() {
    if (this.processing) return;
    this.processing = true;

    // Simple concurrency limit: process one at a time without reopening
    // the connection — avoids overwhelming the FTP server, which often
    // handles many parallel connections poorly.
    // finally: an unexpected error must never leave the queue locked,
    // which would silently stop every later upload on save.
    try {
      while (this.queue.length > 0) {
        const item = this.queue.shift()!;
        await this.uploadOne(item);
      }
    } finally {
      this.processing = false;
    }
  }

  async uploadFileTo(localPath: string, remotePath: string): Promise<void> {
    await this.exec(async (client) => {
      await client.ensureDir(path.posix.dirname(remotePath));
      await client.uploadFrom(localPath, remotePath);

      // Remembers the new remote mtime (next conflict check baseline) and
      // calibrates clock skew — non-blocking if the server doesn't
      // support MDTM.
      let remoteMtime: number | undefined;
      try {
        const remoteDate = await client.lastMod(remotePath);
        this.clockSkewMs = remoteDate.getTime() - Date.now();
        remoteMtime = remoteDate.getTime();
      } catch {
        // no MDTM: the next check falls back to dates/content
      }
      this.markInSync(localPath, remotePath, { remoteMtime });
    });
    this.localBaselines.delete(localPath);
    this.syncedEmitter.fire(localPath);
  }

  // Returns a remote file's modification date, or null if it doesn't
  // exist yet server-side (or if MDTM isn't supported).
  private async getRemoteModifiedTime(
    remotePath: string
  ): Promise<Date | null> {
    return this.exec(async (client) => {
      try {
        return await client.lastMod(remotePath);
      } catch {
        return null;
      }
    });
  }

  // Before an upload: conflict if the remote file changed since local and
  // remote were last in sync (e.g. a teammate uploaded in the meantime).
  async checkUploadConflict(
    localPath: string,
    remotePath: string
  ): Promise<{ conflict: boolean; remoteDate?: Date }> {
    if (this.config.checkRemoteModifiedTime === false) {
      return { conflict: false };
    }

    const remoteDate = await this.getRemoteModifiedTime(remotePath);
    if (!remoteDate) return { conflict: false };

    // Best case: we know the remote mtime from our own last upload or
    // download. Both values come from the server's clock, so any change
    // (beyond MDTM's 1-second rounding) means something else wrote it.
    const known = this.getState(remotePath)?.remoteMtime;
    if (known !== undefined) {
      return {
        conflict: Math.abs(remoteDate.getTime() - known) >= 1000,
        remoteDate,
      };
    }

    // Otherwise compare with the local mtime from before the current save
    // (or the current mtime for a manual upload) — the remote date is
    // corrected by the estimated clock skew, then a tolerance absorbs
    // residual imprecision.
    const baseline = this.localBaselines.get(localPath);
    const skew = this.clockSkewMs ?? 0;
    const adjustedRemoteMs = remoteDate.getTime() - skew;
    const localMs = baseline?.mtimeMs ?? fs.statSync(localPath).mtimeMs;
    const toleranceMs = (this.config.clockToleranceSeconds ?? 5) * 1000;

    if (adjustedRemoteMs <= localMs + toleranceMs) {
      return { conflict: false, remoteDate };
    }

    // Dates alone raise false alarms here: clock skew not measured yet
    // this session, upload made long after the save, or a file uploaded
    // by a version that didn't remember remote dates. If the server still
    // holds exactly the content we started from, nobody else changed it.
    if (await this.remoteHasContent(remotePath, baseline ?? snapshotFile(localPath))) {
      this.setState(remotePath, {
        ...this.getState(remotePath),
        remoteMtime: remoteDate.getTime(),
      });
      return { conflict: false, remoteDate };
    }
    return { conflict: true, remoteDate };
  }

  // Downloads (in memory, hashed on the fly) only when the sizes match.
  // Any failure counts as "different": keep the conflict, the safe side.
  private async remoteHasContent(
    remotePath: string,
    expected: LocalSnapshot
  ): Promise<boolean> {
    if (expected.sha1 === undefined) return false;
    try {
      return await this.exec(async (client) => {
        if ((await client.size(remotePath)) !== expected.size) return false;
        const hash = crypto.createHash("sha1");
        const sink = new Writable({
          write(chunk, _encoding, done) {
            hash.update(chunk);
            done();
          },
        });
        await client.downloadTo(sink, remotePath);
        return hash.digest("hex") === expected.sha1;
      });
    } catch {
      return false;
    }
  }

  // Before a download: conflict if the local file is newer than the
  // remote version — downloading would overwrite local changes that
  // haven't been uploaded yet.
  async checkDownloadConflict(
    localPath: string,
    remotePath: string
  ): Promise<{ conflict: boolean; localDate?: Date; remoteDate?: Date }> {
    if (
      this.config.checkRemoteModifiedTime === false ||
      !fs.existsSync(localPath)
    ) {
      return { conflict: false };
    }

    const remoteDate = await this.getRemoteModifiedTime(remotePath);
    if (!remoteDate) return { conflict: false };

    const skew = this.clockSkewMs ?? 0;
    const adjustedRemoteMs = remoteDate.getTime() - skew;
    const localDate = fs.statSync(localPath).mtime;
    const toleranceMs = (this.config.clockToleranceSeconds ?? 5) * 1000;

    return {
      conflict: localDate.getTime() > adjustedRemoteMs + toleranceMs,
      localDate,
      remoteDate,
    };
  }

  private async uploadOne(item: QueuedUpload): Promise<void> {
    const fileName = path.basename(item.localPath);

    // The conflict check is inside the try: it connects to the server, so
    // it can fail (network, cancelled password prompt) like the upload.
    try {
      if (!item.force) {
        const { conflict, remoteDate } = await this.checkUploadConflict(
          item.localPath,
          item.remotePath
        );
        if (conflict) {
          this.reportSaveConflict(item, remoteDate);
          return;
        }
      }

      this.statusBar.text = vscode.l10n.t("$(sync~spin) Uploading {0}...", fileName);
      await this.uploadFileTo(item.localPath, item.remotePath);

      const now = new Date().toLocaleTimeString();
      this.statusBar.text = vscode.l10n.t("$(check) Synced {0} ({1})", fileName, now);
      this.onUploadComplete?.();
    } catch (err) {
      this.unsyncedEmitter.fire(this.unsyncedEntry(item, "local"));
      this.statusBar.text = vscode.l10n.t("$(error) Upload failed {0}", fileName);
      vscode.window.showErrorMessage(
        vscode.l10n.t("FTP Upload: failed for {0} — {1}", fileName, String(err))
      );
    }
  }

  // Non-modal on purpose: never interrupt typing. "Upload anyway" goes
  // back through the queue (forced) so the status bar and the remote view
  // are updated like for any other upload.
  private reportSaveConflict(item: QueuedUpload, remoteDate?: Date) {
    const fileName = path.basename(item.localPath);
    this.unsyncedEmitter.fire(this.unsyncedEntry(item, "conflict"));
    this.statusBar.text = vscode.l10n.t("$(warning) Conflict {0}", fileName);
    const when = remoteDate ? remoteDate.toLocaleString() : "";
    const uploadAnyway = vscode.l10n.t("Upload anyway");
    vscode.window
      .showWarningMessage(
        vscode.l10n.t(
          "FTP: \"{0}\" was modified on the server ({1}) since it was last synced — automatic upload skipped.",
          fileName,
          when
        ),
        uploadAnyway
      )
      .then((choice) => {
        if (choice === uploadAnyway) {
          this.queue.push({ ...item, force: true });
          this.processQueue();
        }
      });
  }

  // Manual upload (right-click) of a file OR a directory (recursive),
  // respecting "ignore" patterns and cancellation — unlike enqueueUpload
  // which feeds the silent queue triggered on save. Conflicting files are
  // skipped and passed to onConflict, so the caller can offer to force them
  // (uploadFileTo skips the check).
  async uploadPath(
    localPath: string,
    onFile?: (fileName: string) => void,
    token?: vscode.CancellationToken,
    onConflict?: (conflict: UploadConflict) => void
  ): Promise<void> {
    if (token?.isCancellationRequested) throw new OperationCancelledError();

    const relative = path.relative(this.workspaceFolder.uri.fsPath, localPath);
    if (this.isIgnored(relative)) return;

    const stat = fs.statSync(localPath);

    if (stat.isDirectory()) {
      const entries = fs.readdirSync(localPath, { withFileTypes: true });
      for (const entry of entries) {
        if (token?.isCancellationRequested) {
          throw new OperationCancelledError();
        }
        await this.uploadPath(
          path.join(localPath, entry.name),
          onFile,
          token,
          onConflict
        );
      }
    } else if (stat.isFile()) {
      const remotePath = path
        .join(this.config.remoteRoot, relative)
        .split(path.sep)
        .join("/");

      const { conflict, remoteDate } = await this.checkUploadConflict(
        localPath,
        remotePath
      );
      if (conflict) {
        onConflict?.({
          localPath,
          remotePath,
          relativePath: relative.split(path.sep).join("/"),
          remoteDate,
        });
        return;
      }

      await this.uploadFileTo(localPath, remotePath);
      onFile?.(path.basename(localPath));
    }
  }

  // Lists the contents of a remote directory — used by the tree view.
  async listDirectory(remotePath: string): Promise<RemoteEntry[]> {
    return this.exec(async (client) => {
      const list = await client.list(remotePath);
      return list
        .filter((f) => f.name !== "." && f.name !== "..")
        .map((f) => ({
          name: f.name,
          isDirectory: f.type === FileType.Directory,
          size: f.size,
          modifiedAt: f.modifiedAt,
          rawModifiedAt: f.rawModifiedAt,
        }));
    });
  }

  // Downloads a temporary copy of a remote file for read-only preview or
  // comparison — not a real mounted remote filesystem (the model stays
  // "edit locally, upload on save").
  async downloadToTemp(remotePath: string): Promise<string> {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftp-preview-"));
    const localPath = path.join(tmpDir, path.basename(remotePath));
    await this.exec((client) => client.downloadTo(localPath, remotePath));
    return localPath;
  }

  // Downloads a remote file to a specific local path (not a temp one).
  // Local and remote are now in sync: remember the remote state as the
  // next checks' baseline. A folder download passes its listing entry,
  // which saves an MDTM round-trip per file.
  async downloadFileTo(
    remotePath: string,
    localPath: string,
    entry?: RemoteEntry
  ): Promise<void> {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    await this.exec(async (client) => {
      await client.downloadTo(localPath, remotePath);
      let remoteMtime = entry?.modifiedAt?.getTime();
      if (!entry) {
        try {
          remoteMtime = (await client.lastMod(remotePath)).getTime();
        } catch {
          // no MDTM: the next check falls back to dates/content
        }
      }
      this.markInSync(localPath, remotePath, {
        remoteMtime,
        listSig: entry ? listSig(entry) : undefined,
      });
    });
    this.localBaselines.delete(localPath);
    this.syncedEmitter.fire(localPath);
  }

  // ---- Sync view: what differs between local and server ----

  private scannedKey(): string {
    return `ftpUpload.syncScanned:${this.serverKey()}:${path.posix.normalize(this.config.remoteRoot)}`;
  }

  // Precise remote mtime: the MLSD date from the listing when the server
  // supports it, else MDTM.
  private async remoteMtimeOf(
    remotePath: string,
    entry: RemoteEntry
  ): Promise<number | undefined> {
    if (entry.modifiedAt) return entry.modifiedAt.getTime();
    return (await this.getRemoteModifiedTime(remotePath))?.getTime();
  }

  // Has the server copy changed since the file was last in sync?
  private async remoteChangedSince(
    state: FileSyncState,
    remotePath: string,
    entry: RemoteEntry
  ): Promise<boolean> {
    const sig = listSig(entry);
    if (state.listSig === sig) return false;
    // Only known locally until now, or no date to double-check with.
    if (state.remoteMtime === undefined) return true;

    // The listing line changed or was never recorded: check the date
    // itself. It may be our own upload since, or LIST switching to its
    // "year" format for files older than 6 months.
    const ms = await this.remoteMtimeOf(remotePath, entry);
    if (ms !== undefined && Math.abs(ms - state.remoteMtime) < 1000) {
      this.setState(remotePath, { ...state, listSig: sig });
      return false;
    }
    return true;
  }

  // No sync history: same size, and either the server copy isn't newer
  // than the local file or the contents are identical.
  private async looksSame(
    localPath: string,
    local: fs.Stats,
    remotePath: string,
    remote: RemoteEntry,
    remoteMtime?: number
  ): Promise<boolean> {
    if (local.size !== remote.size) return false;
    if (remoteMtime !== undefined) {
      const toleranceMs = (this.config.clockToleranceSeconds ?? 5) * 1000;
      const adjustedRemoteMs = remoteMtime - (this.clockSkewMs ?? 0);
      if (adjustedRemoteMs <= local.mtimeMs + toleranceMs) return true;
    }
    return this.remoteHasContent(remotePath, snapshotFile(localPath));
  }

  private async classify(
    relativePath: string,
    local: fs.Stats | undefined,
    remote: RemoteEntry | undefined,
    firstScan: boolean
  ): Promise<SyncEntry | null> {
    const localPath = path.join(
      this.workspaceFolder.uri.fsPath,
      ...relativePath.split("/")
    );
    const remotePath = this.remotePathFor(relativePath);
    const entry = (
      kind: SyncEntry["kind"],
      guessed = false
    ): SyncEntry => ({
      folder: this.workspaceFolder,
      localPath,
      remotePath,
      relativePath,
      kind,
      guessed,
      localMissing: !local,
      remoteMissing: !remote,
    });

    const state = this.getState(remotePath);
    if (!state) {
      if (local && remote) {
        const remoteMtime = await this.remoteMtimeOf(remotePath, remote);
        if (await this.looksSame(localPath, local, remotePath, remote, remoteMtime)) {
          this.markInSync(localPath, remotePath, { remoteMtime, listSig: listSig(remote) });
          return null;
        }
        const remoteNewer =
          remoteMtime !== undefined &&
          remoteMtime - (this.clockSkewMs ?? 0) > local.mtimeMs;
        return entry(remoteNewer ? "remote" : "local", true);
      }
      // Only on the server: always worth knowing, it may be needed locally.
      if (remote) return entry("remote");
      if (firstScan) {
        // Only local, no history (notes, docs, files never deployed):
        // reference point for the next scans rather than noise.
        this.markInSync(localPath, remotePath, {});
        return null;
      }
      return entry("local"); // new since the last scan
    }

    if (!local && remote) {
      // Only on the server (never downloaded, or deleted locally): listed
      // unless the user dismissed it and it hasn't changed since.
      const remoteChanged = await this.remoteChangedSince(state, remotePath, remote);
      return !state.dismissed || remoteChanged ? entry("remote") : null;
    }

    let localChanged = false;
    if (local && state.localMtime !== undefined) {
      localChanged = !this.localUnchangedSince(localPath, local, remotePath, state);
    } else if (local && state.remoteMtime !== undefined) {
      // No local reference (state from 0.5.0, which only kept the remote
      // date, or a server-only file then): changed if edited after the
      // server copy was written.
      const toleranceMs = (this.config.clockToleranceSeconds ?? 5) * 1000;
      localChanged =
        local.mtimeMs > state.remoteMtime - (this.clockSkewMs ?? 0) + toleranceMs;
    } else if (local) {
      localChanged = true;
    }
    const remoteChanged =
      !!remote && (await this.remoteChangedSince(state, remotePath, remote));

    if (localChanged && remoteChanged) return entry("conflict");
    if (localChanged) return entry("local");
    if (remoteChanged) return entry("remote");

    // In sync: complete a state that had no local reference yet.
    if (local && state.localMtime === undefined) {
      this.setState(remotePath, {
        ...this.getState(remotePath),
        localMtime: local.mtimeMs,
        localSize: local.size,
      });
    }
    return null;
  }

  // Walks local and remote trees together and returns what differs since
  // the last sync. Only folders present on BOTH sides are compared: a
  // folder on one side only (uploads/cache on the server, docs/tests
  // locally) is not part of what gets deployed. Deletions are not listed.
  async scanForChanges(
    token: vscode.CancellationToken,
    onProgress?: (folder: string, filesChecked: number) => void
  ): Promise<SyncEntry[]> {
    const firstScan = !this.context.workspaceState.get<boolean>(this.scannedKey());
    const root = this.workspaceFolder.uri.fsPath;
    const results: SyncEntry[] = [];
    let checked = 0;

    const walk = async (relDir: string): Promise<void> => {
      if (token.isCancellationRequested) throw new OperationCancelledError();
      onProgress?.(relDir || "/", checked);

      const remoteEntries = await this.listDirectory(this.remotePathFor(relDir));
      let localDirents: fs.Dirent[];
      try {
        localDirents = fs.readdirSync(path.join(root, relDir), { withFileTypes: true });
      } catch {
        return;
      }
      const remoteByName = new Map(remoteEntries.map((e) => [e.name, e]));
      const localByName = new Map(localDirents.map((d) => [d.name, d]));
      const names = [...new Set([...remoteByName.keys(), ...localByName.keys()])].sort();

      for (const name of names) {
        if (token.isCancellationRequested) throw new OperationCancelledError();
        const rel = relDir ? `${relDir}/${name}` : name;
        const remote = remoteByName.get(name);
        const local = localByName.get(name);

        if (remote?.isDirectory || local?.isDirectory()) {
          if (remote?.isDirectory && local?.isDirectory() && !this.isIgnored(rel + "/")) {
            await walk(rel);
          }
          continue;
        }
        if (this.isIgnored(rel)) continue;

        let localStat: fs.Stats | undefined;
        if (local?.isFile()) {
          try {
            localStat = fs.statSync(path.join(root, rel));
          } catch {
            // vanished meanwhile
          }
        }
        if (!localStat && !remote) continue;

        const found = await this.classify(rel, localStat, remote, firstScan);
        if (found) results.push(found);
        checked++;
      }
    };

    await walk("");
    await this.context.workspaceState.update(this.scannedKey(), true);
    return results;
  }

  // Local files changed since they were last in sync, found from the
  // remembered state alone — no server access. Run at startup so changes
  // made while VS Code was closed, or before a restart, are listed again.
  async findLocalChanges(): Promise<SyncEntry[]> {
    const root = this.workspaceFolder.uri.fsPath;
    const results: SyncEntry[] = [];

    const walk = async (relDir: string): Promise<void> => {
      let dirents: fs.Dirent[];
      try {
        dirents = await fs.promises.readdir(path.join(root, relDir), { withFileTypes: true });
      } catch {
        return;
      }
      for (const d of dirents) {
        const rel = relDir ? `${relDir}/${d.name}` : d.name;
        if (d.isDirectory()) {
          if (!this.isIgnored(rel + "/")) await walk(rel);
          continue;
        }
        if (!d.isFile() || this.isIgnored(rel)) continue;

        const remotePath = this.remotePathFor(rel);
        const state = this.getState(remotePath);
        if (state?.localMtime === undefined) continue; // no history: unknown
        const localPath = path.join(root, ...rel.split("/"));
        try {
          const stat = await fs.promises.stat(localPath);
          if (!this.localUnchangedSince(localPath, stat, remotePath, state)) {
            results.push({
              folder: this.workspaceFolder,
              localPath,
              remotePath,
              relativePath: rel,
              kind: "local",
            });
          }
        } catch {
          // vanished meanwhile
        }
      }
    };

    await walk("");
    return results;
  }

  // "Mark as synced": takes both sides as they are now as the new
  // reference, e.g. for a difference the user knows is fine.
  async acceptCurrentState(localPath: string, remotePath: string): Promise<void> {
    let remote: RemoteEntry | undefined;
    try {
      const list = await this.listDirectory(path.posix.dirname(remotePath));
      remote = list.find((e) => e.name === path.posix.basename(remotePath));
    } catch {
      // folder missing on the server
    }
    const remoteMtime = remote ? await this.remoteMtimeOf(remotePath, remote) : undefined;
    this.markInSync(localPath, remotePath, {
      remoteMtime,
      listSig: remote ? listSig(remote) : undefined,
      // Server-only file: hide it from the next scans until it changes.
      dismissed: !fs.existsSync(localPath) || undefined,
    });
    this.syncedEmitter.fire(localPath);
  }

  // For files that just changed on disk (outside or inside the editor):
  // still in sync, changed locally only, or changed on both sides — the
  // server copy also changed since the last sync, e.g. Claude just edited
  // an outdated local copy. Never throws: an unreachable server just
  // leaves the file as a local change.
  async checkLocalChanges(
    localPaths: string[],
    eventTimes?: Map<string, number>
  ): Promise<{ entries: SyncEntry[]; inSync: string[] }> {
    const entries: SyncEntry[] = [];
    const inSync: string[] = [];
    const listings = new Map<string, Map<string, RemoteEntry> | null>();

    for (const localPath of localPaths) {
      const relativePath = this.trackedRelativePath(localPath);
      if (!relativePath) continue;

      let local: fs.Stats;
      try {
        local = fs.statSync(localPath);
      } catch {
        inSync.push(localPath); // deleted: nothing to upload
        continue;
      }
      if (!local.isFile()) continue;

      const remotePath = this.remotePathFor(relativePath);
      const state = this.getState(remotePath);
      if (state && this.localUnchangedSince(localPath, local, remotePath, state)) {
        inSync.push(localPath); // e.g. written by our own download, or rewritten identically
        continue;
      }

      // No local reference to compare with: only a real write counts. A
      // disk event can also come from a tool touching the file without
      // changing it; its mtime then stays in the past.
      const noLocalReference = !state || state.localMtime === undefined;
      const eventAt = eventTimes?.get(localPath);
      if (noLocalReference && eventAt !== undefined && local.mtimeMs < eventAt - RECENT_WRITE_MS) {
        continue;
      }

      const dir = path.posix.dirname(remotePath);
      if (!listings.has(dir)) {
        try {
          const list = await this.listDirectory(dir);
          listings.set(dir, new Map(list.map((e) => [e.name, e])));
        } catch {
          listings.set(dir, null);
        }
      }
      const listing = listings.get(dir);
      const remote = listing?.get(path.posix.basename(remotePath));
      const base = { folder: this.workspaceFolder, localPath, remotePath, relativePath };
      const remoteMissing = listing ? !remote : undefined;

      // No local reference, but the server has the very same content: in
      // sync — and from now on with a reference.
      if (noLocalReference && remote && !remote.isDirectory && remote.size === local.size) {
        try {
          if (await this.remoteHasContent(remotePath, snapshotFile(localPath))) {
            this.markInSync(localPath, remotePath, {
              remoteMtime: await this.remoteMtimeOf(remotePath, remote),
              listSig: listSig(remote),
            });
            inSync.push(localPath);
            continue;
          }
        } catch {
          // can't tell: fall through and list it
        }
      }

      if (!state || (state.remoteMtime === undefined && state.listSig === undefined)) {
        entries.push({ ...base, kind: "local", remoteMissing });
        continue;
      }

      let remoteChanged = false;
      if (remote && !remote.isDirectory) {
        try {
          remoteChanged = await this.remoteChangedSince(state, remotePath, remote);
        } catch {
          // can't tell: treat as a plain local change
        }
      }
      entries.push({ ...base, kind: remoteChanged ? "conflict" : "local", remoteMissing });
    }
    return { entries, inSync };
  }

  // Custom recursive download rather than basic-ftp's built-in
  // downloadToDir: if the control socket resets mid-way (long transfer,
  // server timeout), we reconnect and retry only the failed file instead
  // of losing everything.
  // onFile is called after each downloaded file, for progress reporting on
  // the caller's side. A single file failing (e.g. a broken symlink or a
  // permission issue causing "550 Failed to open file") is reported via
  // onError and skipped, rather than aborting the rest of the folder.
  async downloadDirectoryTo(
    remotePath: string,
    localPath: string,
    onFile?: (fileName: string) => void,
    token?: vscode.CancellationToken,
    onError?: (fileName: string, err: unknown) => void
  ): Promise<void> {
    if (token?.isCancellationRequested) throw new OperationCancelledError();

    fs.mkdirSync(localPath, { recursive: true });
    const entries = await this.listDirectory(remotePath);

    for (const entry of entries) {
      if (token?.isCancellationRequested) throw new OperationCancelledError();

      const childRemote = remotePath.replace(/\/$/, "") + "/" + entry.name;
      const childLocal = path.join(localPath, entry.name);

      if (entry.isDirectory) {
        try {
          await this.downloadDirectoryTo(childRemote, childLocal, onFile, token, onError);
        } catch (err) {
          if (err instanceof OperationCancelledError) throw err;
          onError?.(entry.name + "/", err);
        }
      } else {
        try {
          await this.downloadFileTo(childRemote, childLocal, entry);
          onFile?.(entry.name);
        } catch (err) {
          if (err instanceof OperationCancelledError) throw err;
          onError?.(entry.name, err);
        }
      }
    }
  }

  async deleteFile(remotePath: string): Promise<void> {
    await this.exec((client) => client.remove(remotePath));
  }

  // basic-ftp recursively removes the directory's contents before
  // removing the directory itself.
  async deleteDirectory(remotePath: string): Promise<void> {
    await this.exec((client) => client.removeDir(remotePath));
  }

  async testConnection(): Promise<boolean> {
    try {
      await this.ensureConnected();
      vscode.window.showInformationMessage(
        vscode.l10n.t("FTP: connection successful ✓")
      );
      return true;
    } catch (err) {
      vscode.window.showErrorMessage(
        vscode.l10n.t("FTP: connection failed — {0}", String(err))
      );
      return false;
    }
  }

  dispose() {
    this.flushSyncStates();
    this.client?.close();
    this.statusBar.dispose();
    this.syncedEmitter.dispose();
    this.unsyncedEmitter.dispose();
  }
}
