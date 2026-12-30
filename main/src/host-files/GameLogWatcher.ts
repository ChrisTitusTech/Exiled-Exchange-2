import { promises as fs, watch, watchFile, unwatchFile, type FSWatcher } from "fs";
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

export class GameLogWatcher {
  private _wantedPath: string | null = null;
  get actualPath() {
    return this._state?.path ?? null;
  }

  private _state: {
    offset: number;
    path: string;
    file: fs.FileHandle;
    isReading: boolean;
    readBuff: Buffer;
    watcher: FSWatcher | null;
    usingPolling: boolean;
  } | null = null;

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
      await this.closeState();
      return;
    }

    if (this._wantedPath !== logFile) {
      this._wantedPath = logFile;
      await this.closeState();
    } else {
      return;
    }

    if (!logFile.length) {
      const guessedPath = await guessFileLocation(POSSIBLE_PATH);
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
      this._state = this.buildWatchState(logFile, file, stats.size);
    } catch {
      this.logger.write("error [GameLogWatcher] Failed to watch file.");
    }
  }

  private buildWatchState(logFile: string, file: fs.FileHandle, offset: number) {
    let watcher: FSWatcher | null = null;
    let usingPolling = false;
    try {
      watcher = watch(logFile, { persistent: false }, (eventType) => {
        if (eventType === "rename") {
          void this.reopenState(logFile);
        } else {
          this.handleFileChange();
        }
      });
      watcher.on("error", () => {
        if (this._state?.path === logFile && !this._state.usingPolling) {
          this._state.watcher?.close();
          this._state.watcher = null;
          this._state.usingPolling = true;
          watchFile(logFile, { interval: 450 }, () => {
            this.handleFileChange();
          });
        }
      });
    } catch {
      usingPolling = true;
      watchFile(logFile, { interval: 450 }, () => {
        this.handleFileChange();
      });
    }
    return {
      path: logFile,
      file,
      offset,
      isReading: false,
      readBuff: Buffer.allocUnsafe(64 * 1024),
      watcher,
      usingPolling,
    };
  }

  private async reopenState(logFile: string) {
    if (this._wantedPath === null || this._state?.path !== logFile) return;
    await this.closeState();
    try {
      const file = await fs.open(logFile, "r");
      this._state = this.buildWatchState(logFile, file, 0);
      this.handleFileChange();
    } catch {
      this.logger.write(
        "warn [GameLogWatcher] Log file rotated; failed to reopen.",
      );
    }
  }

  private async closeState() {
    if (!this._state) return;
    const state = this._state;
    this._state = null;
    if (state.watcher) {
      state.watcher.close();
    }
    if (state.usingPolling) {
      unwatchFile(state.path);
    }
    await state.file.close();
  }

  private handleFileChange() {
    if (this._state && !this._state.isReading) {
      this._state.isReading = true;
      this.readToEOF();
    }
  }

  private async readToEOF() {
    if (!this._state) return;

    const state = this._state;
    const { file, readBuff } = state;
    try {
      const stats = await file.stat();
      if (stats.size < state.offset) {
        state.offset = 0;
      }
      const { bytesRead } = await file.read(
        readBuff,
        0,
        readBuff.length,
        state.offset,
      );

      if (bytesRead) {
        const str = readBuff.toString("utf8", 0, bytesRead);
        const lines = str
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length);
        this.server.sendEventTo("broadcast", {
          name: "MAIN->CLIENT::game-log",
          payload: { lines },
        });
      }

      if (bytesRead) {
        state.offset += bytesRead;
        await this.readToEOF();
      } else {
        state.isReading = false;
      }
    } catch {
      state.isReading = false;
    }
  }
}
