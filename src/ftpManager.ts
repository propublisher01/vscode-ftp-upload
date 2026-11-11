import * as vscode from "vscode";
import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as crypto from "crypto";
import { Writable } from "stream";
import { Client, FileType } from "basic-ftp";
import { minimatch } from "minimatch";
import { FtpSyncConfig, getPassword, configFilePath } from "./config";

export interface RemoteEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  modifiedAt?: Date;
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

function snapshotFile(localPath: string): LocalSnapshot {
  const stat = fs.statSync(localPath);
  return {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    sha1:
      stat.size <= MAX_CONTENT_COMPARE_BYTES
        ? crypto.createHash("sha1").update(fs.readFileSync(localPath)).digest("hex")
        : undefined,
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

  // Remote modification time (server clock, ms) of each file right after
  // we last uploaded or downloaded it — the last known "in sync" state.
  // A conflict is then simply "the remote mtime changed since", a
  // server-vs-server comparison that needs no clock skew guessing.
  // Persisted in workspaceState (keyed by server) so it survives restarts.
  private syncedRemoteMtimes: Map<string, number> | null = null;
  private syncedStorageKey = "";
  private persistTimer: NodeJS.Timeout | undefined;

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

  private syncedMtimes(): Map<string, number> {
    const key = `ftpUpload.syncedRemoteMtimes:${this.config.user}@${this.config.host}:${this.config.port}`;
    if (this.syncedRemoteMtimes && this.syncedStorageKey === key) {
      return this.syncedRemoteMtimes;
    }
    // Server changed in the config: save the previous server's entries first.
    if (this.syncedRemoteMtimes) this.flushSyncedMtimes();

    const stored = this.context.workspaceState.get<Record<string, number>>(key, {});
    this.syncedRemoteMtimes = new Map(Object.entries(stored));
    this.syncedStorageKey = key;
    return this.syncedRemoteMtimes;
  }

  // undefined = forget (unknown state, fall back to the local baseline).
  private rememberRemoteMtime(remotePath: string, ms: number | undefined) {
    const map = this.syncedMtimes();
    const key = path.posix.normalize(remotePath);
    if (ms === undefined) {
      if (!map.delete(key)) return;
    } else {
      map.set(key, ms);
    }
    // Debounced: a folder upload would otherwise rewrite the whole map
    // once per file.
    this.persistTimer ??= setTimeout(() => this.flushSyncedMtimes(), 1000);
  }

  private flushSyncedMtimes() {
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    if (!this.syncedRemoteMtimes) return;
    void this.context.workspaceState.update(
      this.syncedStorageKey,
      Object.fromEntries(this.syncedRemoteMtimes)
    );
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
    if (this.syncedMtimes().has(path.posix.normalize(remotePath))) return;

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
      try {
        const remoteDate = await client.lastMod(remotePath);
        this.clockSkewMs = remoteDate.getTime() - Date.now();
        this.rememberRemoteMtime(remotePath, remoteDate.getTime());
      } catch {
        this.rememberRemoteMtime(remotePath, undefined);
      }
    });
    this.localBaselines.delete(localPath);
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
    const known = this.syncedMtimes().get(path.posix.normalize(remotePath));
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
      this.rememberRemoteMtime(remotePath, remoteDate.getTime());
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
        }));
    });
  }

  // Downloads a temporary copy of a remote file for read-only preview —
  // not a real mounted remote filesystem (the model stays "edit locally,
  // upload on save").
  async downloadToTemp(remotePath: string): Promise<string> {
    const client = await this.ensureConnected();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ftp-preview-"));
    const localPath = path.join(tmpDir, path.basename(remotePath));
    await client.downloadTo(localPath, remotePath);
    return localPath;
  }

  // Downloads a remote file to a specific local path (not a temp one) —
  // used by the tree view's "Download" action. Local and remote are now in
  // sync, so the remote mtime becomes the next conflict check's baseline.
  // rememberRemoteTime=false skips the extra MDTM round-trip (folder
  // downloads) and just forgets the old baseline instead, so a stale one
  // can't raise a false conflict on the next save.
  async downloadFileTo(
    remotePath: string,
    localPath: string,
    rememberRemoteTime = true
  ): Promise<void> {
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    await this.exec(async (client) => {
      await client.downloadTo(localPath, remotePath);
      if (!rememberRemoteTime) return;
      try {
        const remoteDate = await client.lastMod(remotePath);
        this.rememberRemoteMtime(remotePath, remoteDate.getTime());
      } catch {
        this.rememberRemoteMtime(remotePath, undefined);
      }
    });
    if (!rememberRemoteTime) this.rememberRemoteMtime(remotePath, undefined);
    this.localBaselines.delete(localPath);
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
          await this.downloadFileTo(childRemote, childLocal, false);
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
    this.flushSyncedMtimes();
    this.client?.close();
    this.statusBar.dispose();
  }
}
