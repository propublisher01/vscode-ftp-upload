import * as vscode from "vscode";
import * as path from "path";
import { FtpManager, OperationCancelledError, SyncEntry } from "./ftpManager";

type Kind = SyncEntry["kind"];
const KIND_ORDER: Kind[] = ["conflict", "remote", "local"];

// Quiet time after the last disk change before checking the batch: Claude
// (or a script) usually writes several files in a row.
const WATCH_DEBOUNCE_MS = 1500;
// A file saved in the editor with auto-upload on is handled by the save
// flow; disk events for it within this window are skipped.
const EXPECTED_UPLOAD_MS = 10_000;

function groupLabel(kind: Kind): string {
  switch (kind) {
    case "conflict":
      return vscode.l10n.t("Changed on both sides (conflict)");
    case "remote":
      return vscode.l10n.t("Changed on the server");
    case "local":
      return vscode.l10n.t("Changed locally");
  }
}

class SyncGroupItem extends vscode.TreeItem {
  constructor(public readonly kind: Kind, count: number) {
    super(groupLabel(kind), vscode.TreeItemCollapsibleState.Expanded);
    this.id = `group:${kind}`;
    this.description = String(count);
    this.contextValue = `ftpSyncGroup:${kind}`;
    this.iconPath = new vscode.ThemeIcon(
      kind === "conflict" ? "warning" : kind === "remote" ? "cloud-download" : "cloud-upload"
    );
  }
}

class SyncFileItem extends vscode.TreeItem {
  constructor(public readonly entry: SyncEntry, showFolder: boolean) {
    super(path.posix.basename(entry.relativePath), vscode.TreeItemCollapsibleState.None);
    this.id = `file:${entry.localPath}`;
    this.resourceUri = vscode.Uri.file(entry.localPath);
    this.iconPath = vscode.ThemeIcon.File;
    this.contextValue = `ftpSyncFile:${entry.kind}`;

    const parts: string[] = [];
    const dir = path.posix.dirname(entry.relativePath);
    if (dir !== ".") parts.push(dir);
    if (showFolder) parts.push(entry.folder.name);
    if (entry.localMissing) parts.push(vscode.l10n.t("only on the server"));
    else if (entry.remoteMissing) parts.push(vscode.l10n.t("not on the server"));
    this.description = parts.join(" · ");

    const lines = [entry.relativePath];
    lines.push(
      entry.kind === "conflict"
        ? vscode.l10n.t("Changed locally AND on the server since the last sync. Compare before choosing which version to keep.")
        : entry.kind === "remote"
          ? vscode.l10n.t("Changed on the server since the last sync. Download it before editing it.")
          : vscode.l10n.t("Changed locally since the last sync, not uploaded yet.")
    );
    if (entry.guessed) {
      lines.push(vscode.l10n.t("No sync history for this file: the direction was guessed from the dates."));
    }
    this.tooltip = lines.join("\n");

    this.command = {
      command: "ftpUpload.syncCompare",
      title: vscode.l10n.t("Compare with Server"),
      arguments: [this],
    };
  }
}

type SyncItem = SyncGroupItem | SyncFileItem;

// The "FTP Sync" view: files that differ between local and server, fed by
// a disk watcher (live, local side), server scans (on demand), and the
// upload-on-save flow (skipped/failed uploads).
export class SyncController
  implements vscode.TreeDataProvider<SyncItem>, vscode.Disposable
{
  private entries = new Map<string, SyncEntry>(); // by local path
  private readonly changeEmitter = new vscode.EventEmitter<SyncItem | undefined>();
  readonly onDidChangeTreeData = this.changeEmitter.event;

  private pendingPaths = new Set<string>();
  private eventTimes = new Map<string, number>();
  private debounceTimer: NodeJS.Timeout | undefined;
  private flushChain: Promise<void> = Promise.resolve();
  private expectedUploads = new Map<string, number>();
  private attached = new WeakSet<FtpManager>();

  private readonly statusItem: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly getManager: (folder: vscode.WorkspaceFolder) => FtpManager | null,
    private readonly onRemoteChanged: () => void
  ) {
    this.statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 98);
    this.statusItem.command = "ftpUpload.syncView.focus";

    const watcher = vscode.workspace.createFileSystemWatcher("**/*");
    const onDisk = (uri: vscode.Uri) => this.onDiskChange(uri);
    this.disposables.push(
      this.statusItem,
      this.changeEmitter,
      watcher,
      watcher.onDidChange(onDisk),
      watcher.onDidCreate(onDisk),
      vscode.commands.registerCommand("ftpUpload.scanServer", () => this.scanServer()),
      vscode.commands.registerCommand("ftpUpload.syncUpload", (item?: SyncItem, items?: SyncItem[]) =>
        this.upload(this.resolve(item, items, ["local"]))
      ),
      vscode.commands.registerCommand("ftpUpload.syncUploadAll", () =>
        this.upload(this.ofKind("local"))
      ),
      vscode.commands.registerCommand("ftpUpload.syncDownload", (item?: SyncItem, items?: SyncItem[]) =>
        this.download(this.resolve(item, items, ["remote"]))
      ),
      vscode.commands.registerCommand("ftpUpload.syncDownloadAll", () =>
        this.download(this.ofKind("remote"))
      ),
      vscode.commands.registerCommand("ftpUpload.syncCompare", (item?: SyncItem) =>
        item instanceof SyncFileItem ? this.compare(item.entry) : undefined
      ),
      vscode.commands.registerCommand("ftpUpload.syncMarkSynced", (item?: SyncItem, items?: SyncItem[]) =>
        this.markSynced(this.resolve(item, items, []))
      )
    );

    // Throws "No view is registered" when the extension was updated in a
    // window that still has the previous version's views (no reload).
    // Everything else keeps working; the view appears after a reload.
    try {
      this.disposables.push(
        vscode.window.createTreeView("ftpUpload.syncView", {
          treeDataProvider: this,
          canSelectMany: true,
        })
      );
    } catch {
      this.statusItem.command = "workbench.action.reloadWindow";
      const reload = vscode.l10n.t("Reload Window");
      void vscode.window
        .showInformationMessage(
          vscode.l10n.t("FTP: the extension was updated — reload the window to show the new FTP Sync view."),
          reload
        )
        .then((choice) => {
          if (choice === reload) {
            void vscode.commands.executeCommand("workbench.action.reloadWindow");
          }
        });
    }
    this.updateStatus();
  }

  dispose() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.disposables.forEach((d) => d.dispose());
  }

  // Wires a manager's events; called by getManager for each manager.
  attach(manager: FtpManager) {
    if (this.attached.has(manager)) return;
    this.attached.add(manager);
    this.disposables.push(
      manager.onDidSyncFile((localPath) => this.remove([localPath])),
      manager.onDidLeaveUnsynced((entry) => this.upsert([entry]))
    );
  }

  // The save flow is about to upload this file: don't double-check it.
  expectUpload(localPath: string) {
    this.expectedUploads.set(localPath, Date.now());
  }

  // ---- Tree ----

  getTreeItem(element: SyncItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: SyncItem): SyncItem[] {
    if (!element) {
      return KIND_ORDER.map((kind) => [kind, this.ofKind(kind).length] as const)
        .filter(([, count]) => count > 0)
        .map(([kind, count]) => new SyncGroupItem(kind, count));
    }
    if (element instanceof SyncGroupItem) {
      const showFolder = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;
      return this.ofKind(element.kind)
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath))
        .map((e) => new SyncFileItem(e, showFolder));
    }
    return [];
  }

  // ---- Model ----

  private ofKind(kind: Kind): SyncEntry[] {
    return [...this.entries.values()].filter((e) => e.kind === kind);
  }

  private upsert(entries: SyncEntry[]) {
    if (entries.length === 0) return;
    for (const e of entries) this.entries.set(e.localPath, e);
    this.changed();
  }

  private remove(localPaths: string[]) {
    let any = false;
    for (const p of localPaths) any = this.entries.delete(p) || any;
    if (any) this.changed();
  }

  private changed() {
    this.changeEmitter.fire(undefined);
    this.updateStatus();
  }

  private updateStatus() {
    const local = this.ofKind("local").length;
    const remote = this.ofKind("remote").length;
    const conflict = this.ofKind("conflict").length;
    if (local + remote + conflict === 0) {
      this.statusItem.hide();
      return;
    }
    const parts: string[] = [];
    if (local) parts.push(`$(cloud-upload) ${local}`);
    if (remote) parts.push(`$(cloud-download) ${remote}`);
    if (conflict) parts.push(`$(warning) ${conflict}`);
    this.statusItem.text = parts.join("  ");
    this.statusItem.tooltip = vscode.l10n.t(
      "FTP: {0} to upload, {1} to download, {2} in conflict — click to show",
      local,
      remote,
      conflict
    );
    this.statusItem.backgroundColor = conflict
      ? new vscode.ThemeColor("statusBarItem.warningBackground")
      : undefined;
    this.statusItem.show();
  }

  // Command arguments → entries: a multi-selection, a group (all its
  // files), one file, or nothing (palette/title: every file of `kinds`).
  private resolve(item: SyncItem | undefined, items: SyncItem[] | undefined, kinds: Kind[]): SyncEntry[] {
    const picked = items && items.length > 0 ? items : item ? [item] : [];
    if (picked.length === 0) return kinds.flatMap((k) => this.ofKind(k));
    return picked.flatMap((i) => (i instanceof SyncGroupItem ? this.ofKind(i.kind) : [i.entry]));
  }

  // ---- Local side: disk watcher ----

  private onDiskChange(uri: vscode.Uri) {
    if (uri.scheme !== "file") return;
    // Cheap pre-filter for the noisiest folders; the precise "ignore"
    // patterns are applied per folder in flush().
    if (/[\\/](\.git|node_modules)[\\/]/.test(uri.fsPath)) return;
    this.pendingPaths.add(uri.fsPath);
    this.eventTimes.set(uri.fsPath, Date.now());
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      const paths = [...this.pendingPaths];
      this.pendingPaths.clear();
      this.flushChain = this.flushChain.then(() => this.checkPaths(paths)).catch(() => undefined);
    }, WATCH_DEBOUNCE_MS);
  }

  private async checkPaths(paths: string[]) {
    const now = Date.now();
    const byFolder = new Map<vscode.WorkspaceFolder, string[]>();
    for (const p of paths) {
      const expectedAt = this.expectedUploads.get(p);
      if (expectedAt !== undefined && now - expectedAt < EXPECTED_UPLOAD_MS) continue;
      this.expectedUploads.delete(p);
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(p));
      if (!folder) continue;
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), p]);
    }

    const newConflicts: SyncEntry[] = [];
    for (const [folder, folderPaths] of byFolder) {
      const manager = this.getManager(folder);
      if (!manager) continue;
      this.attach(manager);
      const eventTimes = new Map(folderPaths.map((p) => [p, this.eventTimes.get(p) ?? now]));
      for (const p of folderPaths) this.eventTimes.delete(p);
      const { entries, inSync } = await manager.checkLocalChanges(folderPaths, eventTimes);
      for (const e of entries) {
        if (e.kind === "conflict" && this.entries.get(e.localPath)?.kind !== "conflict") {
          newConflicts.push(e);
        }
      }
      this.upsert(entries);
      this.remove(inSync);
    }
    if (newConflicts.length > 0) this.notifyConflicts(newConflicts);
  }

  // The case this view exists for: a local copy edited (by Claude, a
  // script…) while the server had a newer version. Said right away, not
  // at upload time.
  private async notifyConflicts(conflicts: SyncEntry[]) {
    const compare = vscode.l10n.t("Compare");
    const show = vscode.l10n.t("Show");
    const message =
      conflicts.length === 1
        ? vscode.l10n.t(
            "FTP: \"{0}\" was just modified locally, but the server copy has also changed since the last sync.",
            conflicts[0].relativePath
          )
        : vscode.l10n.t(
            "FTP: {0} files just modified locally have also changed on the server since the last sync.",
            conflicts.length
          );
    const choice = await vscode.window.showWarningMessage(
      message,
      ...(conflicts.length === 1 ? [compare, show] : [show])
    );
    if (choice === compare) await this.compare(conflicts[0]);
    if (choice === show) await vscode.commands.executeCommand("ftpUpload.syncView.focus");
  }

  // At startup: local changes recorded nowhere but visible from the
  // remembered sync state (no server access).
  async loadLocalChanges() {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const manager = this.getManager(folder);
      if (!manager) continue;
      this.attach(manager);
      try {
        const found = await manager.findLocalChanges();
        this.upsert(found.filter((e) => !this.entries.has(e.localPath)));
      } catch {
        // best effort
      }
    }
  }

  // ---- Server side: scan ----

  private async scanServer() {
    const folders = (vscode.workspace.workspaceFolders ?? [])
      .map((folder) => ({ folder, manager: this.getManager(folder) }))
      .filter((f): f is { folder: vscode.WorkspaceFolder; manager: FtpManager } => !!f.manager);
    if (folders.length === 0) {
      vscode.window.showWarningMessage(vscode.l10n.t("FTP: no ftp-sync.json config in this workspace."));
      return;
    }

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: vscode.l10n.t("FTP: scanning the server"),
          cancellable: true,
        },
        async (progress, token) => {
          for (const { folder, manager } of folders) {
            this.attach(manager);
            const found = await manager.scanForChanges(token, (dir, checked) =>
              progress.report({
                message: vscode.l10n.t("{0}: {1} — {2} file(s) checked", folder.name, dir, checked),
              })
            );

            // The scan is authoritative for what it compared; entries it
            // didn't cover (e.g. a new local folder) are re-checked.
            const foundPaths = new Set(found.map((e) => e.localPath));
            const leftovers = [...this.entries.values()]
              .filter((e) => e.folder.uri.toString() === folder.uri.toString() && !foundPaths.has(e.localPath))
              .map((e) => e.localPath);
            for (const p of leftovers) this.entries.delete(p);
            const recheck = await manager.checkLocalChanges(leftovers);
            this.upsert([...found, ...recheck.entries]);
            this.changed();
          }
        }
      );
    } catch (err) {
      if (err instanceof OperationCancelledError) {
        vscode.window.showInformationMessage(vscode.l10n.t("FTP: scan cancelled."));
      } else {
        vscode.window.showErrorMessage(vscode.l10n.t("FTP: scan failed — {0}", String(err)));
      }
      return;
    }

    const total = this.entries.size;
    if (total === 0) {
      vscode.window.showInformationMessage(vscode.l10n.t("FTP: local files and server are in sync."));
    } else {
      await vscode.commands.executeCommand("ftpUpload.syncView.focus");
    }
  }

  // ---- Actions ----

  private async upload(entries: SyncEntry[]) {
    if (entries.length === 0) return;
    const conflicts = entries.filter((e) => e.kind === "conflict");
    if (conflicts.length > 0) {
      const overwrite = vscode.l10n.t("Upload anyway");
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t(
          "{0} of these files also changed on the server. Uploading replaces the server version with yours. Continue?",
          conflicts.length
        ),
        { modal: true, detail: conflicts.map((e) => e.relativePath).join("\n") },
        overwrite
      );
      if (choice !== overwrite) return;
    }

    const failed: string[] = [];
    const newConflicts: SyncEntry[] = [];
    let done = 0;
    await this.run(vscode.l10n.t("FTP: uploading ({0} item(s))", entries.length), entries, async (e, manager) => {
      // Not yet known as a conflict: the server may have changed since
      // this file was listed.
      if (e.kind !== "conflict") {
        const { conflict } = await manager.checkUploadConflict(e.localPath, e.remotePath);
        if (conflict) {
          newConflicts.push({ ...e, kind: "conflict" });
          return;
        }
      }
      await manager.uploadFileTo(e.localPath, e.remotePath);
      done++;
    }, failed);

    this.upsert(newConflicts);
    this.onRemoteChanged();
    this.report(vscode.l10n.t("FTP: {0} file(s) uploaded.", done), failed);
    if (newConflicts.length > 0) {
      vscode.window.showWarningMessage(
        vscode.l10n.t(
          "FTP: {0} file(s) changed on the server in the meantime and were not uploaded: see the conflicts in the FTP Sync view.",
          newConflicts.length
        )
      );
    }
  }

  private async download(entries: SyncEntry[]) {
    if (entries.length === 0) return;
    const withLocalChanges = entries.filter((e) => e.kind !== "remote");
    if (withLocalChanges.length > 0) {
      const overwrite = vscode.l10n.t("Download");
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t(
          "{0} of these files were also changed locally. Downloading replaces your local changes with the server version. Continue?",
          withLocalChanges.length
        ),
        { modal: true, detail: withLocalChanges.map((e) => e.relativePath).join("\n") },
        overwrite
      );
      if (choice !== overwrite) return;
    }

    const failed: string[] = [];
    let done = 0;
    await this.run(vscode.l10n.t("FTP: downloading ({0} item(s))", entries.length), entries, async (e, manager) => {
      await manager.downloadFileTo(e.remotePath, e.localPath);
      done++;
    }, failed);
    this.report(vscode.l10n.t("FTP: {0} file(s) downloaded.", done), failed);
  }

  private async markSynced(entries: SyncEntry[]) {
    for (const e of entries) {
      const manager = this.getManager(e.folder);
      if (!manager) continue;
      try {
        await manager.acceptCurrentState(e.localPath, e.remotePath);
      } catch (err) {
        vscode.window.showErrorMessage(
          vscode.l10n.t("FTP: could not mark \"{0}\" as synced — {1}", e.relativePath, String(err))
        );
      }
    }
  }

  // Server version on the left (read-only temp copy), local on the right:
  // changes can be merged into the local file, then uploaded.
  private async compare(entry: SyncEntry) {
    if (entry.remoteMissing) {
      await vscode.window.showTextDocument(vscode.Uri.file(entry.localPath));
      return;
    }
    const manager = this.getManager(entry.folder);
    if (!manager) return;
    try {
      const remoteCopy = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: vscode.l10n.t("FTP: downloading \"{0}\"", entry.relativePath) },
        () => manager.downloadToTemp(entry.remotePath)
      );
      if (entry.localMissing) {
        await vscode.window.showTextDocument(vscode.Uri.file(remoteCopy), { preview: true });
        return;
      }
      await vscode.commands.executeCommand(
        "vscode.diff",
        vscode.Uri.file(remoteCopy),
        vscode.Uri.file(entry.localPath),
        vscode.l10n.t("{0} (server ↔ local)", path.posix.basename(entry.relativePath))
      );
    } catch (err) {
      vscode.window.showErrorMessage(
        vscode.l10n.t("FTP: could not open \"{0}\" — {1}", entry.remotePath, String(err))
      );
    }
  }

  // Runs one transfer per entry with a cancellable progress notification;
  // a failing file is reported, not fatal for the others.
  private async run(
    title: string,
    entries: SyncEntry[],
    action: (entry: SyncEntry, manager: FtpManager) => Promise<void>,
    failed: string[]
  ) {
    try {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        async (progress, token) => {
          for (let i = 0; i < entries.length; i++) {
            if (token.isCancellationRequested) throw new OperationCancelledError();
            const e = entries[i];
            progress.report({
              message: vscode.l10n.t("[{0}/{1}] {2}", i + 1, entries.length, e.relativePath),
            });
            const manager = this.getManager(e.folder);
            if (!manager) continue;
            this.attach(manager);
            try {
              await action(e, manager);
            } catch (err) {
              failed.push(`${e.relativePath} (${err})`);
            }
          }
        }
      );
    } catch (err) {
      if (!(err instanceof OperationCancelledError)) throw err;
    }
  }

  private report(success: string, failed: string[]) {
    if (failed.length === 0) {
      vscode.window.showInformationMessage(success);
      return;
    }
    const list =
      failed.length <= 5
        ? failed.join(", ")
        : vscode.l10n.t("{0}, +{1} more", failed.slice(0, 5).join(", "), failed.length - 5);
    vscode.window.showWarningMessage(
      vscode.l10n.t("FTP: {0} file(s) failed: {1}", failed.length, list)
    );
  }
}
