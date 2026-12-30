import {
  promises as fs,
  watch,
  watchFile,
  unwatchFile,
  type FSWatcher,
} from "fs";
import path from "path";
import { app } from "electron";
import { guessFileLocation } from "./utils";
import { ServerEvents } from "../server";
import { Logger } from "../RemoteLogger";
import { FileWriter } from "./FileWriter";

const POSSIBLE_PATH =
  process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Grinding Gear Games\\Path of Exile 2\\logs\\Client.txt",
        "C:\\Program Files (x86)\\Steam\\steamapps\\common\\Path of Exile 2\\logs\\Client.txt",
      ]
    : process.platform === "linux"
      ? [
          path.join(
            app.getPath("home"),
            ".wine/drive_c/Program Files (x86)/Grinding Gear Games/Path of Exile 2/logs/Client.txt",
          ),
          path.join(
            app.getPath("home"),
            ".local/share/Steam/steamapps/common/Path of Exile 2/logs/Client.txt",
          ),
        ]
      : process.platform === "darwin"
        ? [
            path.join(
              app.getPath("home"),
              "Library/Caches/com.GGG.PathOfExile/Logs/Client.txt",
            ),
          ]
        : [];

interface WatchState {
  offset: number;
  ino: number;
  path: string;
  file: fs.FileHandle;
  isReading: boolean;
  readBuff: Buffer;
  watcher: FSWatcher | null;
  pollListener: (() => void) | null;
}

export class GameLogWatcher {
  private _wantedPath: string | null = null;
  private generation = 0;
  private isReopening = false;
  private recoveryPoll: { path: string; listener: () => void } | null = null;
  get actualPath() {
    return this._state?.path ?? null;
  }

  private _state: WatchState | null = null;

  constructor(
    private server: ServerEvents,
    private logger: Logger,
    private fileWriter: FileWriter,
  ) {
    this.server.onEventAnyClient("CLIENT->MAIN::re-parse-log", async () => {
      if (this._state) {
        // so have file and user set allow client-log to true
        if (!this._state.isReading) {
          this.fileWriter.flushClientLogFile();
          this._state.offset = 0;
          this._state.isReading = true;
          this.readToEOF();
        } else {
          this.logger.write(
            "warn [GameLogWatcher] Asked to re-parse log but currently reading, skipping",
          );
        }
      }
    });
  }

  async restart(logFile: string, readLog: boolean) {
    if (!readLog) {
      this.logger.write("info [GameLogWatcher] disabled");
      this._wantedPath = null;
      await this.closeState();
      return;
    }

    if (this._wantedPath === logFile) {
      return;
    }

    this._wantedPath = logFile;
    const gen = ++this.generation;
    await this.closeState(false);
    if (gen !== this.generation || this._wantedPath === null) {
      return;
    }

    if (!logFile.length) {
      const guessedPath = await guessFileLocation(POSSIBLE_PATH);
      if (gen !== this.generation || this._wantedPath === null) {
        return;
      }
      if (guessedPath) {
        logFile = guessedPath;
      } else {
        if (guessedPath === null) {
          this.logger.write(
            "error [GameLogWatcher] Found 2 log files, please enter one into settings:",
          );
          for (const path of POSSIBLE_PATH) {
            this.logger.write(`\n ${path}`);
          }
        } else {
          this.logger.write("error [GameLogWatcher] No log file found");
        }
        return;
      }
    }

    try {
      const file = await fs.open(logFile, "r");
      const stats = await file.stat();
      if (gen !== this.generation || this._wantedPath === null) {
        await file.close().catch(() => {});
        return;
      }
      this._state = this.buildWatchState(logFile, file, stats.size, stats.ino);
    } catch {
      this.logger.write("error [GameLogWatcher] Failed to watch file.");
    }
  }

  private buildWatchState(
    logFile: string,
    file: fs.FileHandle,
    offset: number,
    ino: number,
  ): WatchState {
    let watcher: FSWatcher | null = null;
    let pollListener: (() => void) | null = null;
    const startPolling = (target: WatchState | null) => {
      if (pollListener) return;
      const listener = () => {
        this.handleFileChange();
      };
      pollListener = listener;
      if (target) {
        target.pollListener = listener;
      }
      watchFile(logFile, { interval: 450 }, listener);
    };
    try {
      watcher = watch(logFile, { persistent: false }, (eventType) => {
        if (eventType === "rename") {
          void this.reopenState(logFile);
        } else {
          this.handleFileChange();
        }
      });
      const createdWatcher = watcher;
      createdWatcher.on("error", () => {
        if (
          this._state?.watcher === createdWatcher &&
          !this._state.pollListener
        ) {
          this._state.watcher = null;
          createdWatcher.close();
          startPolling(this._state);
        }
      });
    } catch {
      startPolling(null);
    }
    return {
      path: logFile,
      file,
      offset,
      ino,
      isReading: false,
      readBuff: Buffer.allocUnsafe(64 * 1024),
      watcher,
      pollListener,
    };
  }

  private async reopenState(logFile: string) {
    if (
      this.isReopening ||
      this._wantedPath === null ||
      this._state?.path !== logFile
    ) {
      return;
    }
    this.isReopening = true;
    const prevIno = this._state.ino;
    const prevOffset = this._state.offset;
    const gen = ++this.generation;
    try {
      await this.closeState(false);
      if (gen !== this.generation || this._wantedPath === null) return;
      const file = await fs.open(logFile, "r");
      const stats = await file.stat();
      if (gen !== this.generation || this._wantedPath === null) {
        await file.close().catch(() => {});
        return;
      }
      const nextOffset =
        stats.ino !== 0 && stats.ino === prevIno && stats.size >= prevOffset
          ? prevOffset
          : 0;
      this._state = this.buildWatchState(logFile, file, nextOffset, stats.ino);
      this.handleFileChange();
    } catch {
      if (gen === this.generation && this._wantedPath !== null) {
        let attempting = false;
        let finished = false;
        const recoveryListener = async () => {
          if (
            finished ||
            attempting ||
            gen !== this.generation ||
            this._wantedPath === null
          ) {
            if (gen !== this.generation || this._wantedPath === null) {
              unwatchFile(logFile, recoveryListener);
              if (this.recoveryPoll?.listener === recoveryListener) {
                this.recoveryPoll = null;
              }
            }
            return;
          }
          attempting = true;
          try {
            const file = await fs.open(logFile, "r");
            const stats = await file.stat();
            if (
              finished ||
              gen !== this.generation ||
              this._wantedPath === null
            ) {
              await file.close().catch(() => {});
              unwatchFile(logFile, recoveryListener);
              if (this.recoveryPoll?.listener === recoveryListener) {
                this.recoveryPoll = null;
              }
              return;
            }
            finished = true;
            unwatchFile(logFile, recoveryListener);
            if (this.recoveryPoll?.listener === recoveryListener) {
              this.recoveryPoll = null;
            }
            const nextOffset =
              stats.ino !== 0 &&
              stats.ino === prevIno &&
              stats.size >= prevOffset
                ? prevOffset
                : 0;
            this._state = this.buildWatchState(
              logFile,
              file,
              nextOffset,
              stats.ino,
            );
            this.handleFileChange();
          } catch {
            // File still absent during rotation; retry on next poll tick.
          } finally {
            attempting = false;
          }
        };
        this.recoveryPoll = { path: logFile, listener: recoveryListener };
        watchFile(logFile, { interval: 450 }, recoveryListener);
        this.logger.write(
          "warn [GameLogWatcher] Log file rotated; polling until recreated.",
        );
      }
    } finally {
      this.isReopening = false;
    }
  }

  private async closeState(bumpGeneration = true) {
    if (bumpGeneration) {
      this.generation += 1;
    }
    if (this.recoveryPoll) {
      unwatchFile(this.recoveryPoll.path, this.recoveryPoll.listener);
      this.recoveryPoll = null;
    }
    if (!this._state) return;
    const state = this._state;
    this._state = null;
    if (state.watcher) {
      state.watcher.close();
    }
    if (state.pollListener) {
      unwatchFile(state.path, state.pollListener);
    }
    try {
      await state.file.close();
    } catch {
      // Ignore close errors during teardown/rotation.
    }
  }

  private handleFileChange() {
    if (this._state && !this._state.isReading) {
      this._state.isReading = true;
      void this.readToEOF(this._state);
    }
  }

  private async readToEOF(state = this._state) {
    if (!state) return;
    const { file, readBuff } = state;
    try {
      while (this._state === state) {
        const stats = await file.stat();
        if (this._state !== state) break;
        if (stats.size < state.offset) {
          state.offset = 0;
        }
        const { bytesRead } = await file.read(
          readBuff,
          0,
          readBuff.length,
          state.offset,
        );
        if (this._state !== state || bytesRead === 0) break;

        const str = readBuff.toString("utf8", 0, bytesRead);
        const lines = str
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length);
        if (lines.length > 0) {
          this.server.sendEventTo("broadcast", {
            name: "MAIN->CLIENT::game-log",
            payload: { lines },
          });
        }
        state.offset += bytesRead;
      }
    } catch {
      // Read/stat error (e.g. concurrent rotation); release reader flag.
    } finally {
      state.isReading = false;
    }
  }
}
