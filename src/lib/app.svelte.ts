// App state and actions. Components read this and call its methods; only
// this module talks to the backend for vault/chest/note flows.
import { listen } from "@tauri-apps/api/event";
import { Channel } from "@tauri-apps/api/core";
import * as api from "./backend";
import type {
  AppInfo, ChestInfo, NoteFormat, NoteSummary, OpenedNote, TreeEntry, VaultView,
} from "./backend";
import { Engine } from "./engine";
import { pageOf, splitDest } from "./pdf";
import { ui } from "./ui.svelte";

const SAVE_DELAY_MS = 400;

export type Toast = {
  id: number;
  kind: "info" | "error";
  text: string;
  action?: { label: string; run: () => void };
};

export type EngineStatus = "stopped" | "starting" | "running" | "failed";

/** Per-device UI conveniences (never vault data). Failures are ignored. */
const local = {
  get(key: string): string | null {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key: string, value: string) {
    try {
      localStorage.setItem(key, value);
    } catch {
      /* storage unavailable */
    }
  },
};

class AppStore {
  info = $state<AppInfo | null>(null);
  /** True until the first vault decision is made (avoids a flash of the start screen). */
  booting = $state(true);
  vault = $state<VaultView | null>(null);
  /** A note opened on its own from the system, outside any chest. */
  single = $state(false);
  chest = $state<ChestInfo | null>(null);
  tree = $state<TreeEntry[]>([]);
  notes = $state<NoteSummary[]>([]);
  note = $state<OpenedNote | null>(null);
  /** Bumped to rebuild the editor (another note, or a reload from disk). */
  editorKey = $state(0);
  /** Current editor text, for the Markdown preview. */
  liveText = $state("");
  engine = $state.raw<Engine | null>(null);
  engineStatus = $state<EngineStatus>("stopped");
  previewUrl = $state<string | null>(null);
  /** The PDF shown in the side panel. `jump` changes on every request to
   *  show `page`, so following the same link twice scrolls back to it. */
  pdf = $state<{ path: string; page: number | null; jump: number; reload: number } | null>(null);
  /** The image shown in the side panel. */
  image = $state<string | null>(null);
  /** Folder selected in the tree; new notes go here. */
  selectedDir = $state<string | null>(null);
  linksVersion = $state(0);
  toasts = $state<Toast[]>([]);
  busy = $state<string | null>(null);

  private lastSaved = "";
  private pending: { path: string; text: string } | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private refreshTimer: ReturnType<typeof setTimeout> | undefined;
  private toastId = 0;
  private dark = window.matchMedia("(prefers-color-scheme: dark)").matches;

  // ---- feedback -------------------------------------------------------

  toast(text: string, kind: Toast["kind"] = "info", action?: Toast["action"]) {
    const id = ++this.toastId;
    this.toasts.push({ id, kind, text, action });
    setTimeout(() => this.dismiss(id), kind === "error" ? 9000 : 4500);
  }

  dismiss(id: number) {
    this.toasts = this.toasts.filter((t) => t.id !== id);
  }

  fail = (e: unknown) => {
    this.toast(e instanceof Error ? e.message : String(e), "error");
  };

  // ---- startup and vaults --------------------------------------------

  async boot() {
    try {
      await listen<{ paths: string[] }>("vault-changed", (e) => this.onVaultChanged(e.payload.paths));
      await listen("open-file", () => void this.openHandedFile());
      this.info = await api.appInfo();
      const recent = this.info.reopenLastVault ? this.info.recentVaults[0] : undefined;
      const first = this.info.startupVault ?? recent;
      if (await this.openHandedFile()) {
        // opened from the system: that file wins over the last vault
      } else if (first) await this.openVault(first, { quiet: !this.info.startupVault });
      // A quiet update check, once the app is up.
      if (this.info.autoCheckUpdates && this.info.canSelfUpdate) {
        setTimeout(() => void this.checkForUpdate(), 4000);
      }
    } finally {
      this.booting = false;
    }
  }

  // ---- updates ---------------------------------------------------------

  update = $state<api.UpdateInfo | null>(null);
  updateStatus = $state<"idle" | "checking" | "none" | "available" | "installing" | "error">("idle");
  updateError = $state<string | null>(null);

  async setAutoCheckUpdates(enabled: boolean) {
    await api.setAutoCheckUpdates(enabled);
    if (this.info) this.info.autoCheckUpdates = enabled;
  }

  /** Looks for a newer release; quietly unless `loud` (the Settings button). */
  async checkForUpdate(loud = false) {
    this.updateStatus = "checking";
    this.updateError = null;
    try {
      this.update = await api.checkUpdate();
      this.updateStatus = this.update ? "available" : "none";
      if (this.update && !loud) {
        this.toast(`Amber ${this.update.version} is available.`, "info", {
          label: "Update",
          run: () => void this.installUpdate(),
        });
      }
    } catch (e) {
      this.updateStatus = "error";
      this.updateError = e instanceof Error ? e.message : String(e);
      if (loud) this.fail(e);
    }
  }

  /** Saves, downloads the update (with progress) and restarts into it. */
  async installUpdate() {
    if (!this.update) return;
    if (!this.info?.canSelfUpdate) {
      this.toast("Updates install only in released builds of Amber.");
      return;
    }
    await this.flushSave();
    this.updateStatus = "installing";
    const progress = new Channel<api.UpdateProgress>();
    progress.onmessage = ({ downloaded, total }) => {
      this.busy = total
        ? `Downloading update… ${Math.round((downloaded / total) * 100)}%`
        : `Downloading update… ${(downloaded / 1e6).toFixed(1)} MB`;
    };
    try {
      await api.installUpdate(progress); // restarts Amber on success
    } catch (e) {
      this.updateStatus = "error";
      this.busy = null;
      this.fail(e);
    }
  }

  async setReopenLastVault(enabled: boolean) {
    await api.setReopenLastVault(enabled);
    if (this.info) this.info.reopenLastVault = enabled;
  }

  /** Back to the start screen (recent vaults, create, open, clone). */
  async switchVault() {
    await this.closeVault();
  }

  /**
   * Opens a note file the system handed to Amber: inside its vault and
   * chest if it has one, else on its own. False if there was none.
   */
  async openHandedFile(): Promise<boolean> {
    const path = await api.takeOpenedFile();
    if (!path) return false;
    await this.flushSave();
    try {
      const t = await api.openFile(path);
      if (t.kind === "vault") {
        await this.openVault(t.root);
        if (this.chest?.folder !== t.chest) await this.openChest(t.chest);
        await this.openNote(t.note);
      } else {
        this.closeChest();
        this.vault = t.vault;
        this.single = true;
        await this.startEngine();
        await this.openNote(t.note);
      }
    } catch (e) {
      this.fail(e);
    }
    return true;
  }

  async openVault(path: string, opts: { quiet?: boolean } = {}) {
    await this.flushSave();
    try {
      const v = await api.openVault(path);
      this.closeChest();
      this.single = false;
      this.vault = v;
      this.info = await api.appInfo();
      if (!v.initialized) return; // the UI offers "Make this a vault"
      await this.startEngine();
      const pick =
        v.chests.find((c) => c.isChest && c.folder === v.lastChest) ??
        v.chests.find((c) => c.isChest);
      if (pick) await this.openChest(pick.folder);
    } catch (e) {
      if (opts.quiet) {
        // A recent vault that moved or was deleted: just show the welcome screen.
        this.vault = null;
      } else this.fail(e);
    }
  }

  async closeVault() {
    await this.flushSave();
    this.closeChest();
    this.vault = null;
    this.single = false;
    this.engine = null;
    this.engineStatus = "stopped";
    this.info = await api.appInfo().catch(() => this.info);
  }

  async initVault() {
    try {
      this.vault = await api.initVault();
      await this.startEngine();
    } catch (e) {
      this.fail(e);
    }
  }

  async refreshChests() {
    if (!this.vault) return;
    const chests = await api.listChests().catch(() => null);
    if (chests) this.vault.chests = chests;
  }

  // ---- chests ---------------------------------------------------------

  private closeChest() {
    this.pdf = null;
    this.image = null;
    this.chest = null;
    this.tree = [];
    this.notes = [];
    this.note = null;
    this.previewUrl = null;
    this.selectedDir = null;
  }

  async openChest(folder: string) {
    await this.flushSave();
    try {
      const view = await api.openChest(folder);
      this.closeChest();
      this.chest = view.info;
      this.tree = view.tree;
      this.notes = view.notes;
      const key = `amber:last-note:${this.vault?.root}:${folder}`;
      const last = local.get(key);
      const target = view.notes.find((n) => n.path === last) ?? view.notes[0];
      if (target) await this.openNote(target.path);
    } catch (e) {
      this.fail(e);
    }
  }

  async createChest(name: string, format: NoteFormat) {
    const info = await api.createChest(name, format);
    await this.refreshChests();
    await this.openChest(info.folder);
  }

  async makeChest(folder: string) {
    await api.makeChest(folder);
    await this.refreshChests();
    await this.openChest(folder);
  }

  /** Renames a chest's folder and name; reopens it if it was open. */
  async renameChest(folder: string, name: string) {
    const wasOpen = this.chest?.folder === folder;
    if (wasOpen) await this.flushSave();
    const info = await api.renameChest(folder, name);
    const oldKey = `amber:last-note:${this.vault?.root}:${folder}`;
    const last = local.get(oldKey);
    if (last?.startsWith(`${folder}/`)) {
      local.set(`amber:last-note:${this.vault?.root}:${info.folder}`, info.folder + last.slice(folder.length));
    }
    await this.refreshChests();
    if (wasOpen) await this.openChest(info.folder);
  }

  /** Moves a chest to the trash. If it was open, opens another one. */
  async deleteChest(folder: string) {
    const wasOpen = this.chest?.folder === folder;
    if (wasOpen) {
      await this.flushSave();
      this.closeChest(); // nothing may save into the folder while it goes
    }
    try {
      await api.deleteChest(folder);
    } catch (e) {
      if (wasOpen) await this.openChest(folder);
      throw e;
    }
    await this.refreshChests();
    const next = this.vault?.chests.find((c) => c.isChest);
    if (wasOpen && next) await this.openChest(next.folder);
  }

  /** Picks a first-level vault folder and opens it as a chest. */
  async openFolderAsChest() {
    const info = await api.pickChestFolder();
    if (!info) return;
    await this.refreshChests();
    await this.openChest(info.folder);
  }

  async updateChest(update: api.ChestUpdate) {
    if (!this.chest) return;
    this.chest = await api.updateChest(this.chest.folder, update);
    await this.refreshChests();
  }

  /** Re-reads the tree and note list (after file operations). */
  async refreshChest() {
    if (!this.chest) return;
    const [tree, notes] = await Promise.all([api.tree(), api.noteList()]);
    this.tree = tree;
    this.notes = notes;
    this.linksVersion++;
  }

  // ---- Typst engine -----------------------------------------------------

  async startEngine() {
    if (!this.vault) return;
    this.engine = null;
    this.engineStatus = "starting";
    try {
      const engine = await Engine.start(this.vault.rootUri, () => {
        if (this.engine !== engine) return;
        this.engineStatus = "failed";
        this.engine = null;
        this.previewUrl = null;
      });
      this.engine = engine;
      this.engineStatus = "running";
      this.editorKey++; // attach the LSP client to the open editor
      if (this.note?.format === "typst") await this.startPreview();
    } catch (e) {
      this.engineStatus = "failed";
      this.fail(e);
    }
  }

  /** Whether the page view (Tinymist preview) is showing. */
  private previewWanted = false;

  /** Starts or stops Tinymist's page preview with the page-view panel. */
  async setPreviewWanted(wanted: boolean) {
    if (wanted === this.previewWanted) return;
    this.previewWanted = wanted;
    if (wanted) await this.startPreview();
    else {
      this.previewUrl = null;
      await this.engine?.stopPreview();
    }
  }

  // ---- writing view / "Show Typst" ----------------------------------------

  /** True when the open note shows its plain source ("Show Typst"). */
  sourceMode = $state(false);

  private sourceKey(path: string) {
    return `amber:source:${this.vault?.root}:${path}`;
  }

  /** "Rendered": the note as Typst / Markdown renders it, read-only, in place of the editor. */
  rendered = $state(false);

  toggleSource() {
    if (!this.note) return;
    this.rendered = false;
    this.sourceMode = !this.sourceMode;
    local.set(this.sourceKey(this.note.path), this.sourceMode ? "1" : "0");
  }

  /** The header's Writing | Source | Rendered switch. */
  setMode(mode: "writing" | "source" | "rendered") {
    if (!this.note) return;
    if (mode === "rendered") return void (this.rendered = true);
    this.rendered = false;
    if ((mode === "source") !== this.sourceMode) this.toggleSource();
  }

  private async startPreview() {
    const note = this.note;
    if (!this.previewWanted || !note || note.format !== "typst" || !this.engine) return;
    try {
      const url = await this.engine.startPreview(note.enginePath, this.dark);
      if (this.note?.path === note.path) this.previewUrl = url;
    } catch (e) {
      this.fail(e);
    }
  }

  // ---- notes ----------------------------------------------------------------

  async openNote(path: string) {
    await this.flushSave();
    try {
      const note = await api.openNote(path);
      this.note = note;
      this.lastSaved = note.text;
      this.liveText = note.text;
      this.previewUrl = null;
      this.sourceMode = local.get(this.sourceKey(path)) === "1";
      this.selectedDir = api.dirName(path);
      this.editorKey++;
      this.linksVersion++;
      if (this.vault && this.chest) {
        local.set(`amber:last-note:${this.vault.root}:${this.chest.folder}`, path);
      }
      if (note.format === "typst") await this.startPreview();
      else await this.engine?.stopPreview();
    } catch (e) {
      this.fail(e);
    }
  }

  onEdit = (text: string) => {
    if (!this.note) return;
    this.liveText = text;
    this.pending = { path: this.note.path, text };
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.flushSave(), SAVE_DELAY_MS);
  };

  async flushSave() {
    clearTimeout(this.saveTimer);
    const job = this.pending;
    this.pending = null;
    if (!job) return;
    const current = this.note?.path === job.path;
    try {
      await api.writeNote(job.path, job.text, current ? this.lastSaved : null);
      if (current) this.lastSaved = job.text;
      this.linksVersion++;
      void this.refreshNotesSoon();
    } catch (e) {
      if (current && String(e) === "changed-on-disk") {
        this.pending ??= job; // newer typing, if any, wins
        this.askConflict();
      } else this.fail(e);
    }
  }

  /** The open note changed outside Amber while it has unsaved edits. */
  private askConflict() {
    const note = this.note;
    if (!note || (ui.dialog?.kind === "confirm" && ui.dialog.title === CONFLICT_TITLE)) return;
    clearTimeout(this.saveTimer); // no autosave until the user decides
    ui.open({
      kind: "confirm",
      title: CONFLICT_TITLE,
      text: `${api.baseName(note.path)} was changed by another app. Keep your version (replaces their changes) or use theirs (drops your edits here)?`,
      submit: "Keep mine",
      cancel: "Use theirs",
      onsubmit: async () => {
        const job = this.pending;
        this.pending = null;
        if (!job) return;
        await api.writeNote(job.path, job.text);
        if (this.note?.path === job.path) this.lastSaved = job.text;
      },
      oncancel: () => {
        this.pending = null;
        void this.reloadNote().catch(this.fail);
      },
    });
  }

  /** Replaces the open note with what is on disk. */
  private async reloadNote() {
    const note = this.note;
    if (!note) return;
    const disk = await api.openNote(note.path);
    this.note = disk;
    this.lastSaved = disk.text;
    this.liveText = disk.text;
    this.editorKey++;
  }

  /** Titles can change while typing; refresh the list lazily. */
  private refreshNotesSoon() {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(async () => {
      this.notes = await api.noteList().catch(() => this.notes);
    }, 1000);
  }

  /** Path for a new note named `name` (may include folders) in `dir`. */
  notePath(name: string, format: NoteFormat, dir?: string | null): string {
    const chest = this.chest!.folder;
    let clean = name.trim().replace(/^\/+/, "");
    if (!/\.(typ|md)$/.test(clean)) clean += `.${api.extOf(format)}`;
    const base = dir && dir.startsWith(chest) ? dir : chest;
    return `${base}/${clean}`;
  }

  async createNote(path: string, template?: string | null) {
    const created = await api.createNote(path, template);
    await this.refreshChest();
    await this.openNote(created);
  }

  /** Copies files and folders dropped from outside into `dir` (a chest folder). */
  async importDropped(entries: FileSystemEntry[], dir: string) {
    const files: { path: string; file: File }[] = [];
    const walk = async (entry: FileSystemEntry, at: string): Promise<void> => {
      if (entry.name.startsWith(".")) return; // .DS_Store, .git: no hidden files in the vault
      if (entry.isFile) {
        const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
        files.push({ path: `${at}/${entry.name}`, file });
        return;
      }
      const reader = (entry as FileSystemDirectoryEntry).createReader();
      // readEntries returns the folder in batches; an empty batch ends it.
      for (;;) {
        const batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail));
        if (!batch.length) break;
        for (const child of batch) await walk(child, `${at}/${entry.name}`);
      }
    };
    try {
      for (const entry of entries) await walk(entry, dir);
    } catch (e) {
      return this.fail(e);
    }
    if (!files.length) return;
    this.busy = `Copying ${files.length} file${files.length === 1 ? "" : "s"}…`;
    let copied = 0;
    try {
      for (const { path, file } of files) {
        await api.importFile(path, new Uint8Array(await file.arrayBuffer()));
        copied++;
      }
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy = null;
      await this.refreshChest();
    }
    if (copied) this.toast(`Copied ${copied} file${copied === 1 ? "" : "s"} into ${api.baseName(dir)}`);
  }

  async createFolder(path: string) {
    await api.createFolder(path);
    await this.refreshChest();
    this.selectedDir = path;
  }

  /** Renames; returns what could follow (links to update) for the caller to offer. */
  async rename(from: string, to: string): Promise<api.RenameResult> {
    await this.flushSave();
    const result = await api.renamePath(from, to);
    const open = this.note?.path;
    const pdf = this.pdf;
    if (pdf && (pdf.path === from || pdf.path.startsWith(`${from}/`))) {
      this.pdf = { ...pdf, path: to + pdf.path.slice(from.length) };
    }
    const image = this.image;
    if (image && (image === from || image.startsWith(`${from}/`))) this.image = to + image.slice(from.length);
    await this.refreshChest();
    if (open && (open === from || open.startsWith(`${from}/`))) {
      await this.openNote(to + open.slice(from.length));
    }
    return result;
  }

  async updateLinks(moves: [string, string][]) {
    await this.flushSave();
    const changed = await api.updateLinks(moves);
    await this.refreshChest();
    const open = this.note?.path;
    if (open && changed.includes(open)) await this.openNote(open);
    this.toast(`Updated links in ${changed.length} note${changed.length === 1 ? "" : "s"}`);
  }

  async trash(path: string) {
    await this.flushSave();
    await api.trashPath(path);
    if (this.pdf && (this.pdf.path === path || this.pdf.path.startsWith(`${path}/`))) this.pdf = null;
    if (this.image && (this.image === path || this.image.startsWith(`${path}/`))) this.image = null;
    const open = this.note?.path;
    if (open && (open === path || open.startsWith(`${path}/`))) {
      this.note = null;
      this.previewUrl = null;
      await this.engine?.stopPreview();
    }
    await this.refreshChest();
    this.toast(`Moved ${api.baseName(path)} to the trash`);
  }

  /** Shows a PDF in the side panel, at `page` if given. */
  openPdf(path: string, page: number | null = null) {
    const same = this.pdf?.path === path;
    this.pdf = { path, page, jump: (this.pdf?.jump ?? 0) + 1, reload: same ? this.pdf!.reload : 0 };
    ui.rightOpen = true;
    ui.rightTab = "pdf";
  }

  /**
   * Opens a file that isn't a note: PDFs and images in Amber; anything else is only
   * shown in the file manager (never run: a vault may come from anyone).
   */
  openFile(path: string, page: number | null = null) {
    if (/\.pdf$/i.test(path)) this.openPdf(path, page);
    else if (/\.(png|jpe?g|gif|webp|avif|svg)$/i.test(path)) {
      this.image = path;
      ui.rightOpen = true;
      ui.rightTab = "image";
    }
    else void api.revealVaultPath(path).catch(this.fail);
  }

  /**
   * Opens what a `[[link]]` points to: a note (created if missing), or a
   * file such as `paper.pdf#page=12`. `dest` is the link without its label.
   */
  follow = async (dest: string, from = this.note?.path) => {
    if (!from || !this.chest) return;
    const { target, fragment } = splitDest(dest);
    try {
      const resolved = await api.resolveLink(target, from);
      if (resolved && !api.isNotePath(resolved)) return this.openFile(resolved, pageOf(fragment));
      if (resolved) return await this.openNote(resolved);
      // `[[paper.pdf]]` names a file; don't create a note called that.
      if (/\.[a-z0-9]{2,5}$/i.test(target) && !api.isNotePath(target)) {
        this.toast(`There is no file named ${target} in this chest.`, "error");
        return;
      }
      const path = this.notePath(target, this.chest.defaultFormat, this.chest.folder);
      await this.createNote(path);
      this.toast(`Created ${api.baseName(path)}`);
    } catch (e) {
      this.fail(e);
    }
  };

  async exportPdf() {
    const note = this.note;
    if (!note) return;
    await this.flushSave();
    this.busy = "Exporting PDF…";
    try {
      const out = await api.exportPdf(note.path);
      if (out) {
        this.toast(`Exported ${api.baseName(out.path)}`, "info", {
          label: "Show",
          run: () => void api.revealPath(out.path).catch(this.fail),
        });
        if (out.warnings.length) {
          this.toast(`The PDF is missing some parts:\n• ${out.warnings.join("\n• ")}`, "error");
        }
      }
    } catch (e) {
      this.fail(e);
    } finally {
      this.busy = null;
    }
  }

  // ---- changes on disk ------------------------------------------------------

  private async onVaultChanged(paths: string[]) {
    if (!this.vault) return;
    if (!this.single) {
      if (paths.some((p) => !p.includes("/") || p.endsWith("/chest.toml"))) {
        await this.refreshChests();
      }
      const chest = this.chest?.folder;
      if (!chest || !paths.some((p) => p.startsWith(`${chest}/`))) return;
      await this.refreshChest().catch(() => {});
    }
    if (this.pdf && paths.includes(this.pdf.path)) this.pdf = { ...this.pdf, reload: this.pdf.reload + 1 };
    const note = this.note;
    if (!note || !paths.includes(note.path)) return;
    try {
      const disk = await api.openNote(note.path);
      if (disk.text === this.lastSaved || disk.text === this.liveText) return;
      if (this.pending) return this.askConflict();
      this.note = disk;
      this.lastSaved = disk.text;
      this.liveText = disk.text;
      this.editorKey++;
      this.toast(`Reloaded ${api.baseName(note.path)} (changed on disk)`);
    } catch {
      this.note = null;
      this.previewUrl = null;
      this.toast(`${api.baseName(note.path)} was deleted or moved`);
    }
  }
}

const CONFLICT_TITLE = "Changed outside Amber";

export const app = new AppStore();
