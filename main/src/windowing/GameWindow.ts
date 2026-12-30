import type { BrowserWindow } from "electron";
import { EventEmitter } from "events";
import { OverlayController, AttachEvent } from "electron-overlay-window";
import {
  DwmOverlayController,
  shouldUseDwmBackend,
} from "./DwmOverlayController";

export interface GameWindow {
  on: ((
    event: "active-change",
    listener: (isActive: boolean) => void,
  ) => this) &
    ((
      event: "tag-visibility",
      listener: (isVisible: boolean) => void,
    ) => this) &
    ((event: "overlay-focus-lost", listener: () => void) => this);
}
export class GameWindow extends EventEmitter {
  public readonly usesDwmBackend: boolean;
  private dwmController?: DwmOverlayController;
  private _isActive = false;
  private _isOnActiveTag = true;
  private _isTracking = false;

  constructor() {
    super();
    this.usesDwmBackend = shouldUseDwmBackend();
    if (this.usesDwmBackend) {
      this._isOnActiveTag = false;
      this.dwmController = new DwmOverlayController();
    }
  }

  get bounds() {
    if (this.dwmController) {
      return this.dwmController.targetBounds;
    }
    return OverlayController.targetBounds;
  }

  get isActive() {
    return this._isActive;
  }

  set isActive(active: boolean) {
    if (this.isActive !== active) {
      this._isActive = active;
      this.emit("active-change", this._isActive);
    }
  }

  get isOnActiveTag() {
    return this._isOnActiveTag;
  }

  get targetHasFocus() {
    if (this.dwmController) {
      return this.dwmController.targetHasFocus;
    }
    return OverlayController.targetHasFocus;
  }

  get overlayHasFocus() {
    return this.dwmController?.overlayHasFocus ?? false;
  }

  get uiSidebarWidth() {
    // sidebar is 370px at 800x600
    const ratio = 370 / 600;
    return Math.round(this.bounds.height * ratio);
  }

  attach(window: BrowserWindow | undefined, title: string) {
    if (this.dwmController) {
      if (!this._isTracking) {
        this.dwmController.on("focus", () => {
          this.isActive = true;
        });
        this.dwmController.on("blur", () => {
          this.isActive = false;
        });
        this.dwmController.on("tag-visibility", (isVisible: boolean) => {
          if (this._isOnActiveTag !== isVisible) {
            this._isOnActiveTag = isVisible;
            this.emit("tag-visibility", isVisible);
          }
        });
        this.dwmController.on("overlay-focus-lost", () => {
          this.emit("overlay-focus-lost");
        });
        this.dwmController.on("error", () => {
          // Watcher failed to start or reported an X11 error; keep game state safe.
          if (this._isOnActiveTag) {
            this._isOnActiveTag = false;
            this.emit("tag-visibility", false);
          }
          this.isActive = false;
        });
        this.dwmController.on("detach", () => {
          if (this._isOnActiveTag) {
            this._isOnActiveTag = false;
            this.emit("tag-visibility", false);
          }
          this.isActive = false;
        });
        this._isTracking = true;
      }
      this.dwmController.attachByTitle(window, title);
      return;
    }

    if (!this._isTracking) {
      OverlayController.events.on("focus", () => {
        this.isActive = true;
      });
      OverlayController.events.on("blur", () => {
        this.isActive = false;
      });
      OverlayController.attachByTitle(window, title, {
        hasTitleBarOnMac: true,
      });
      this._isTracking = true;
    }
  }

  onAttach(cb: (hasAccess: boolean | undefined) => void) {
    if (this.dwmController) {
      this.dwmController.on("attach", (e: { hasAccess?: boolean }) => {
        cb(e.hasAccess);
      });
      return;
    }
    OverlayController.events.on("attach", (e: AttachEvent) => {
      cb(e.hasAccess);
    });
  }

  activateOverlay() {
    if (this.dwmController) {
      this.dwmController.activateOverlay();
      return;
    }
    OverlayController.activateOverlay();
  }

  focusTarget() {
    if (this.dwmController) {
      this.dwmController.focusTarget();
      return;
    }
    OverlayController.focusTarget();
  }

  configureOverlay() {
    this.dwmController?.configureOverlay();
  }

  raiseOverlay() {
    this.dwmController?.raiseOverlay();
  }

  syncOverlayBounds() {
    this.dwmController?.updateOverlayBounds();
  }

  screenshot() {
    return OverlayController.screenshot();
  }
}
