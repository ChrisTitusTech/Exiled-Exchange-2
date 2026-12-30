import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { app, screen, type BrowserWindow, type Rectangle } from "electron";

export const DWM_OVERLAY_TITLE = "Exiled Exchange 2 Overlay";

export interface DwmOverlayStateEvent {
  windowId: number;
  bounds: Rectangle;
  isFullscreen: boolean;
  onActiveTag: boolean;
  focused: boolean;
  overlayFocused: boolean;
}

type WatcherMessage =
  | ({ type: "attach" } & DwmOverlayStateEvent)
  | ({ type: "state" } & DwmOverlayStateEvent)
  | { type: "detach" }
  | { type: "error"; message: string };

export function shouldUseDwmBackend(): boolean {
  if (process.platform !== "linux" || !process.env.DISPLAY) return false;
  if (process.env.XDG_SESSION_TYPE === "wayland") return false;
  const desktop =
    `${process.env.XDG_CURRENT_DESKTOP ?? ""} ${process.env.DESKTOP_SESSION ?? ""}`.toLowerCase();
  if (desktop.includes("dwm")) {
    return resolveWatcherBinary() !== null;
  }
  return false;
}

function resolveWatcherBinary(): string | null {
  const candidates = [
    path.join(__dirname, "dwm-overlay-watcher"),
    path.join(process.resourcesPath, "dwm-overlay-watcher"),
    path.join(app.getAppPath(), "dist", "dwm-overlay-watcher"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function getNativeWindowId(window: BrowserWindow): number {
  const handle = window.getNativeWindowHandle();
  if (handle.length >= 8) {
    return Number(handle.readBigUInt64LE(0));
  }
  return handle.readUInt32LE(0);
}

export class DwmOverlayController extends EventEmitter {
  public targetBounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  public targetHasFocus = false;
  public overlayHasFocus = false;
  public targetOnActiveTag = false;
  public isAttached = false;

  private electronWindow?: BrowserWindow;
  private watcher?: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private currentTitle = "";
  private isInitialized = false;

  attachByTitle(
    electronWindow: BrowserWindow | undefined,
    targetWindowTitle: string,
  ) {
    if (this.isInitialized) {
      if (this.currentTitle !== targetWindowTitle) {
        this.currentTitle = targetWindowTitle;
        const safeTitle = targetWindowTitle.replace(/[\r\n]+/g, " ").trim();
        this.sendCommand(`set_title ${safeTitle}`);
      }
      return;
    }

    const binary = resolveWatcherBinary();
    if (!binary) {
      this.emit("error", new Error("dwm-overlay-watcher binary not found"));
      return;
    }

    this.isInitialized = true;
    this.electronWindow = electronWindow;
    this.currentTitle = targetWindowTitle;

    const overlayWid = electronWindow ? getNativeWindowId(electronWindow) : 0;
    const proc = spawn(binary, [String(overlayWid), targetWindowTitle], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.watcher = proc;

    app.once("before-quit", () => {
      this.dispose();
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      this.stdoutBuffer += chunk;
      let newlineIdx = this.stdoutBuffer.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = this.stdoutBuffer.slice(0, newlineIdx).trim();
        this.stdoutBuffer = this.stdoutBuffer.slice(newlineIdx + 1);
        if (line.length > 0) {
          this.handleMessage(line);
        }
        newlineIdx = this.stdoutBuffer.indexOf("\n");
      }
    });

    proc.on("exit", () => {
      this.watcher = undefined;
      if (this.isAttached) {
        this.isAttached = false;
        this.targetHasFocus = false;
        this.overlayHasFocus = false;
        this.targetOnActiveTag = false;
        this.emit("detach");
      }
    });
  }

  configureOverlay() {
    this.sendCommand("configure");
  }

  raiseOverlay() {
    if (this.targetOnActiveTag) {
      this.sendCommand("raise");
    }
  }

  activateOverlay() {
    if (!this.electronWindow || !this.targetOnActiveTag) return;
    this.electronWindow.setIgnoreMouseEvents(false);
    this.sendCommand("activate");
  }

  focusTarget() {
    this.electronWindow?.setIgnoreMouseEvents(true);
    this.sendCommand("focus_target");
  }

  updateOverlayBounds() {
    if (
      !this.electronWindow ||
      !this.targetOnActiveTag ||
      this.targetBounds.width <= 0 ||
      this.targetBounds.height <= 0
    ) {
      return;
    }

    const tl = screen.screenToDipPoint({
      x: this.targetBounds.x,
      y: this.targetBounds.y,
    });
    const br = screen.screenToDipPoint({
      x: this.targetBounds.x + this.targetBounds.width,
      y: this.targetBounds.y + this.targetBounds.height,
    });

    this.electronWindow.setBounds({
      x: tl.x,
      y: tl.y,
      width: Math.max(1, br.x - tl.x),
      height: Math.max(1, br.y - tl.y),
    });
  }

  dispose() {
    if (!this.watcher) return;
    this.sendCommand("quit");
    const proc = this.watcher;
    this.watcher = undefined;
    setTimeout(() => {
      if (!proc.killed) {
        proc.kill();
      }
    }, 150);
  }

  private sendCommand(command: string) {
    if (!this.watcher || this.watcher.stdin.destroyed) return;
    this.watcher.stdin.write(`${command}\n`);
  }

  private handleMessage(raw: string) {
    let msg: WatcherMessage;
    try {
      msg = JSON.parse(raw) as WatcherMessage;
    } catch {
      return;
    }

    if (msg.type === "error") {
      this.emit("error", new Error(msg.message));
      return;
    }

    if (msg.type === "detach") {
      this.isAttached = false;
      this.targetHasFocus = false;
      this.overlayHasFocus = false;
      this.targetOnActiveTag = false;
      this.emit("detach");
      return;
    }

    const prevOnActiveTag = this.targetOnActiveTag;
    const prevFocused = this.targetHasFocus;
    const prevOverlayFocused = this.overlayHasFocus;
    const prevBounds = this.targetBounds;

    this.targetOnActiveTag = msg.onActiveTag;
    this.targetHasFocus = msg.focused;
    this.overlayHasFocus = msg.overlayFocused;
    if (msg.onActiveTag && msg.bounds.width > 0 && msg.bounds.height > 0) {
      this.targetBounds = msg.bounds;
    }

    if (msg.type === "attach") {
      this.isAttached = true;
      this.updateOverlayBounds();
      this.emit("attach", { hasAccess: undefined, isFullscreen: msg.isFullscreen });
    }

    if (
      msg.onActiveTag &&
      (msg.bounds.x !== prevBounds.x ||
        msg.bounds.y !== prevBounds.y ||
        msg.bounds.width !== prevBounds.width ||
        msg.bounds.height !== prevBounds.height ||
        !prevOnActiveTag)
    ) {
      this.updateOverlayBounds();
    }

    if (msg.onActiveTag !== prevOnActiveTag || msg.type === "attach") {
      this.emit("tag-visibility", msg.onActiveTag);
    }

    if (
      prevOverlayFocused &&
      !msg.overlayFocused &&
      !msg.focused
    ) {
      this.emit("overlay-focus-lost");
    }

    if (
      msg.focused !== prevFocused ||
      msg.overlayFocused !== prevOverlayFocused ||
      msg.type === "attach"
    ) {
      this.emit(msg.focused ? "focus" : "blur");
    }
  }
}
