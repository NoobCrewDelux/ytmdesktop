import fs from "node:fs";
import path from "node:path";
import log from "electron-log";
import { SpotifyImportOptions, SpotifyLibrary, TrackMatch } from "~shared/spotifyimport/types";

// Crash safety
// ------------
// - library.json and state.json are small-ish and rewritten atomically (write temp file, fsync, rename).
// - matches.jsonl and journal.jsonl are append-only logs. Every line is fsynced before the next step starts, so after a
//   crash or power loss we lose at most the single operation that was in flight.
// - Every write to YouTube Music is idempotent (adds skip duplicates, liking twice is a no-op), so replaying the
//   in-flight operation on resume is harmless.

export type RunStatus = "idle" | "running" | "paused" | "done";

export type ImportState = {
  version: 1;
  selected: string[] | null;
  options: SpotifyImportOptions;
  status: RunStatus;
};

export type JournalEntry =
  | { e: "creating"; pl: string; title: string; existing: string[] | null }
  | { e: "created"; pl: string; yt: string }
  | { e: "added"; pl: string; ids: string[] }
  | { e: "liked"; ids: string[] }
  | { e: "done"; pl: string };

const DEFAULT_STATE: ImportState = {
  version: 1,
  selected: null,
  options: { privacy: "PRIVATE", likedSongsMode: "like" },
  status: "idle"
};

function writeFileAtomic(file: string, data: string) {
  const temp = `${file}.tmp`;
  const fd = fs.openSync(temp, "w");
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`spotifyimport: could not read ${file}`, error);
    return fallback;
  }
}

class AppendLog<T> {
  private fd: number | null = null;

  constructor(private file: string) {}

  /** Read every complete line. A torn last line from a crash is dropped and the file is repaired. */
  readAll(): T[] {
    let text = "";
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const entries: T[] = [];
    const lines = text.split("\n");
    let validLength = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isLast = i === lines.length - 1;
      if (isLast && line === "") break;
      try {
        entries.push(JSON.parse(line));
        validLength += line.length + 1;
      } catch {
        if (isLast) {
          log.warn(`spotifyimport: dropping torn last line in ${path.basename(this.file)}`);
          break;
        }
        log.warn(`spotifyimport: skipping corrupt line ${i + 1} in ${path.basename(this.file)}`);
        validLength += line.length + 1;
      }
    }
    if (validLength > text.length) {
      // The last line is complete but the crash happened before its newline was written
      fs.appendFileSync(this.file, "\n");
    } else {
      const byteLength = Buffer.byteLength(text.slice(0, validLength));
      if (byteLength !== Buffer.byteLength(text)) fs.truncateSync(this.file, byteLength);
    }
    return entries;
  }

  append(entry: T) {
    if (this.fd === null) this.fd = fs.openSync(this.file, "a");
    fs.writeSync(this.fd, JSON.stringify(entry) + "\n");
    fs.fdatasyncSync(this.fd);
  }

  rewrite(entries: T[]) {
    this.close();
    writeFileAtomic(this.file, entries.map(e => JSON.stringify(e) + "\n").join(""));
  }

  close() {
    if (this.fd !== null) {
      fs.closeSync(this.fd);
      this.fd = null;
    }
  }
}

export class ImportStore {
  private readonly libraryFile: string;
  private readonly stateFile: string;
  private readonly matchLog: AppendLog<{ id: string; m: TrackMatch }>;
  private readonly journalLog: AppendLog<JournalEntry>;

  public library: SpotifyLibrary | null = null;
  public state: ImportState = structuredClone(DEFAULT_STATE);
  public matches = new Map<string, TrackMatch>();

  // Journal, folded into lookups
  public created = new Map<string, string>();
  public creating = new Map<string, { title: string; existing: string[] | null }>();
  public added = new Map<string, Set<string>>();
  public liked = new Set<string>();
  public done = new Set<string>();
  private journalEntries: JournalEntry[] = [];

  constructor(private readonly dir: string) {
    this.libraryFile = path.join(dir, "library.json");
    this.stateFile = path.join(dir, "state.json");
    this.matchLog = new AppendLog(path.join(dir, "matches.jsonl"));
    this.journalLog = new AppendLog(path.join(dir, "journal.jsonl"));
  }

  load() {
    fs.mkdirSync(this.dir, { recursive: true });
    this.library = readJson<SpotifyLibrary | null>(this.libraryFile, null);
    this.state = { ...structuredClone(DEFAULT_STATE), ...readJson<Partial<ImportState>>(this.stateFile, {}) };
    this.matches = new Map(this.matchLog.readAll().map(({ id, m }) => [id, m]));
    this.journalEntries = [];
    this.created.clear();
    this.creating.clear();
    this.added.clear();
    this.liked.clear();
    this.done.clear();
    for (const entry of this.journalLog.readAll()) this.apply(entry);
  }

  private apply(entry: JournalEntry) {
    this.journalEntries.push(entry);
    switch (entry.e) {
      case "creating":
        this.creating.set(entry.pl, { title: entry.title, existing: entry.existing });
        break;
      case "created":
        this.created.set(entry.pl, entry.yt);
        this.creating.delete(entry.pl);
        break;
      case "added": {
        const set = this.added.get(entry.pl) ?? new Set<string>();
        entry.ids.forEach(id => set.add(id));
        this.added.set(entry.pl, set);
        break;
      }
      case "liked":
        entry.ids.forEach(id => this.liked.add(id));
        break;
      case "done":
        this.done.add(entry.pl);
        break;
    }
  }

  saveLibrary(library: SpotifyLibrary) {
    this.library = library;
    writeFileAtomic(this.libraryFile, JSON.stringify(library));
  }

  saveState() {
    writeFileAtomic(this.stateFile, JSON.stringify(this.state));
  }

  setStatus(status: RunStatus) {
    this.state.status = status;
    this.saveState();
  }

  addMatch(trackId: string, match: TrackMatch) {
    this.matchLog.append({ id: trackId, m: match });
    this.matches.set(trackId, match);
  }

  record(entry: JournalEntry) {
    this.journalLog.append(entry);
    this.apply(entry);
  }

  /** Forget what was written to YouTube Music (keeps the library and the cache of matches). */
  resetProgress() {
    this.journalLog.rewrite([]);
    this.load();
    this.setStatus("idle");
  }

  /** Search again for songs that weren't found last time. */
  forgetNotFound() {
    const kept = [...this.matches].filter(([, m]) => m.videoId !== null);
    this.matchLog.rewrite(kept.map(([id, m]) => ({ id, m })));
    // Playlists need another pass, but keep everything already written (adds and likes are deduplicated anyway)
    this.journalLog.rewrite(this.journalEntries.filter(e => e.e !== "done"));
    this.load();
  }

  close() {
    this.matchLog.close();
    this.journalLog.close();
  }
}
