# Changelog

## 0.6.4

- A "Sponsor" button (VS Code extension page) and a support link in the
  README, pointing to Buy Me a Coffee.

## 0.6.3

- FTP Sync view: fewer false "Changed locally" entries.
  - A file rewritten with identical content (formatter, git, a tool
    touching it) no longer counts as a change: the sync state now keeps a
    content hash, compared when only the date moved.
  - A file with no sync history is only listed when it was really written
    at the time of the disk event, and not at all if its content is the
    same as on the server (it then gets a sync history).

## 0.6.2

- Fixed: after an automatic update without reloading the window, the
  extension failed to start ("No view is registered with id:
  ftpUpload.syncView"), which also stopped upload on save. Everything now
  starts normally and a message offers to reload the window to show the
  FTP Sync view.
- The `ftpUpload.configFile` setting is now resource-scoped (removes a
  warning repeated in VS Code's logs, and allows a different value per
  folder in a multi-root workspace).

## 0.6.1

- Security: FTP library upgraded to basic-ftp 6 (fixes a VS Code extension
  host crash when the password contains a line break, and CPU/crash
  denial-of-service issues from malicious directory listings), and
  brace-expansion updated (CPU denial of service on crafted ignore
  patterns).
- Passive mode keeps working with servers behind NAT that announce a
  private IP and don't support EPSV: the data connection always goes to
  the server you are connected to, whatever IP it announces (which also
  rules out FTP bounce attacks).
- FTP Sync view: files that exist only on the server (in folders present
  on both sides) are now always listed after a scan, with a Download
  button; *Mark as Synced* hides one until it changes on the server.

## 0.6.0

- New **FTP Sync** view: files changed locally (including outside the
  editor, e.g. by Claude or a script), changed on the server, or changed
  on both sides, with upload/download/compare buttons and a status bar
  counter. Local changes are detected live; a file edited locally while
  the server copy had changed is flagged as a conflict immediately.
  *FTP: Scan Server for Changes* lists what changed on the server since
  the last sync.
- An upload on save that is skipped (conflict) or fails now stays listed
  in the FTP Sync view instead of being forgotten.
- The remote file preview now goes through the shared FTP command queue
  (it could collide with a transfer in progress).

## 0.5.0

- Now also published on [Open VSX](https://open-vsx.org/extension/proPublisher/ftp-upload-on-save)
  (VSCodium, Cursor, Windsurf…).
- Fixed: the "modified on the server" check never triggered on upload on
  save, since saving makes the local file newer than anything on the
  server. The extension now remembers each file's server date after every
  upload/download and warns when it has changed since. For files it has
  no date for yet (e.g. uploaded by an earlier version), a date-based
  alert is only raised if the server's content really differs from the
  version you started editing.
- Manual upload (`FTP: Upload to Server`): files skipped because they
  changed on the server can now be forced, via an "Upload anyway" dialog.
- Fixed: a failure during the pre-upload check (network down, password
  prompt cancelled) could silently stop all later uploads on save until
  VS Code was restarted.

## 0.4.1

- The setup wizard's generated `ftp-sync.json` now ignores `.vscode/**` by
  default, alongside `.git/**` and `node_modules/**`.
- Downloading several selected folders (or a folder containing
  subfolders) no longer gives up on everything else when one subfolder
  fails: that subfolder is skipped and reported, siblings and other
  selected items still download.

## 0.4.0

- Downloading a folder no longer stops at the first file that fails (e.g. a
  broken symlink or a permission issue causing a server "550 Failed to open
  file"): that file is now skipped and reported in a summary at the end,
  and the rest of the folder still downloads.

## 0.3.0

- French translation of the whole interface (commands, views, settings, messages), following VS Code's display language.
- `FTP: Toggle Auto-Upload on Save` now works: session-only pause/resume of upload on save (never writes `ftp-sync.json`), with a status bar reminder while paused.
- Explorer right-click actions are grouped in an **FTP** submenu.

## 0.2.0

- Optional integration with DeploySafe: auto-upload on save is checked for critical
  issues (exposed secrets, hardcoded credentials) first when DeploySafe is installed.
  Configurable via `scanBeforeUpload` in `ftp-sync.json` (default `true`); no effect if
  DeploySafe isn't present.

## 0.1.0

- Initial release: upload on save to FTP/FTPS, remote file explorer, conflict detection based on remote modification time, secure password storage via VS Code SecretStorage, folder upload/download, setup wizard.
