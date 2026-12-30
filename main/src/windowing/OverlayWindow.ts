import path from "path";
import { BrowserWindow, dialog, shell, Menu } from "electron";
import {
  OVERLAY_WINDOW_OPTS,
} from "electron-overlay-window";
import { DWM_OVERLAY_TITLE } from "./DwmOverlayController";
import type { ServerEvents } from "../server";
import type { Logger } from "../RemoteLogger";
import type { GameWindow } from "./GameWindow";

export class OverlayWindow {
  public isInteractable = false;
  public wasUsedRecently = true;
  private window?: BrowserWindow;
  private overlayKey: string = "Shift + Space";
  private isOverlayKeyUsed = false;
  private shouldShowOverlay = true;
  private hideOverlayOnBlur = false;
  private isActivating = false;
  private activationTimer?: NodeJS.Timeout;

  constructor(
    private server: ServerEvents,
    private logger: Logger,
    private poeWindow: GameWindow,
  ) {
    this.server.onEventAnyClient(
      "OVERLAY->MAIN::focus-game",
      this.assertGameActive,
    );
    this.poeWindow.on("active-change", this.handlePoeWindowActiveChange);
    this.poeWindow.on("tag-visibility", this.handlePoeTagVisibilityChange);
    this.poeWindow.on("overlay-focus-lost", this.handleOverlayFocusLost);
    this.poeWindow.onAttach(this.handleOverlayAttached);

    this.server.onEventAnyClient("CLIENT->MAIN::used-recently", (e) => {
      this.wasUsedRecently = e.isOverlay;
    });

    if (process.argv.includes("--no-overlay")) return;

    this.server.onEventAnyClient("OVERLAY->MAIN::render-state", (e) => {
      this.shouldShowOverlay = e.shouldShow;
      this.syncWindowVisibility();
    });

    this.window = new BrowserWindow({
      icon: path.join(__dirname, process.env.STATIC!, "icon.png"),
      ...(this.poeWindow.usesDwmBackend
        ? {
            title: DWM_OVERLAY_TITLE,
            fullscreenable: true,
            skipTaskbar: false,
            frame: false,
            show: false,
            transparent: true,
            backgroundColor: "#00000000",
            resizable: false,
            hasShadow: false,
            alwaysOnTop: false,
          }
        : OVERLAY_WINDOW_OPTS),
      width: 800,
      height: 600,
      webPreferences: {
        allowRunningInsecureContent: false,
        webviewTag: true,
        spellcheck: false,
      },
    });

    if (this.poeWindow.usesDwmBackend) {
      this.window.on("page-title-updated", (event) => {
        event.preventDefault();
      });
      this.window.on("show", () => {
        this.poeWindow.configureOverlay();
        this.poeWindow.raiseOverlay();
      });
      this.window.on("focus", () => {
        this.clearActivating();
      });
      this.window.on("blur", () => {
        if (this.isInteractable && !this.isActivating) {
          this.isInteractable = false;
          this.clearActivating();
          if (this.window && !this.window.isDestroyed()) {
            this.window.setIgnoreMouseEvents(true);
          }
          const gameFocused = this.poeWindow.targetHasFocus;
          if (this.poeWindow.isActive !== gameFocused) {
            this.poeWindow.isActive = gameFocused;
          } else {
            this.server.sendEventTo("broadcast", {
              name: "MAIN->OVERLAY::focus-change",
              payload: {
                game: gameFocused,
                overlay: false,
                usingHotkey: false,
              },
            });
          }
          this.syncWindowVisibility();
        }
      });
    }

    if (process.env.VITE_DEV_SERVER_URL || !this.poeWindow.usesDwmBackend) {
      this.window.setMenu(
        Menu.buildFromTemplate([
          { role: "editMenu" },
          { role: "reload" },
          { role: "toggleDevTools" },
        ]),
      );
    } else {
      this.window.setMenu(null);
    }

    this.window.webContents.on("before-input-event", this.handleExtraCommands);
    this.window.webContents.on(
      "did-attach-webview",
      (_, webviewWebContents) => {
        webviewWebContents.on("before-input-event", this.handleExtraCommands);
      },
    );

    this.window.webContents.setWindowOpenHandler((details) => {
      shell.openExternal(details.url);
      return { action: "deny" };
    });
  }

  loadAppPage(port: number) {
    const url =
      process.env.VITE_DEV_SERVER_URL || `http://localhost:${port}/index.html`;

    if (!this.window) {
      shell.openExternal(url);
      return;
    }

    if (process.env.VITE_DEV_SERVER_URL) {
      this.window.loadURL(url);
      this.window.webContents.openDevTools({ mode: "detach", activate: false });
    } else {
      this.window.loadURL(url);
    }
  }

  assertOverlayActive = () => {
    if (this.poeWindow.usesDwmBackend && !this.poeWindow.isOnActiveTag) {
      this.isOverlayKeyUsed = false;
      return;
    }
    if (!this.isInteractable) {
      this.isInteractable = true;
      if (this.poeWindow.usesDwmBackend) {
        this.isActivating = true;
        if (this.activationTimer) clearTimeout(this.activationTimer);
        this.activationTimer = setTimeout(this.clearActivating, 250);
      }

      this.onOverlayActive();

      this.poeWindow.activateOverlay();
      if (this.poeWindow.isActive) {
        this.poeWindow.isActive = false;
      } else if (this.poeWindow.usesDwmBackend) {
        this.server.sendEventTo("broadcast", {
          name: "MAIN->OVERLAY::focus-change",
          payload: {
            game: false,
            overlay: true,
            usingHotkey: this.isOverlayKeyUsed,
          },
        });
        this.isOverlayKeyUsed = false;
      }
    }
  };

  assertGameActive = () => {
    if (this.isInteractable) {
      this.isInteractable = false;
      this.clearActivating();
      this.poeWindow.focusTarget();
      if (this.poeWindow.usesDwmBackend) {
        const gameFocused = this.poeWindow.targetHasFocus;
        const usingHotkey = this.isOverlayKeyUsed;
        this.isOverlayKeyUsed = false;
        if (this.poeWindow.isActive !== gameFocused) {
          this.poeWindow.isActive = gameFocused;
        } else {
          this.server.sendEventTo("broadcast", {
            name: "MAIN->OVERLAY::focus-change",
            payload: {
              game: gameFocused,
              overlay: false,
              usingHotkey,
            },
          });
        }
        // Keep visible while target is on the active tag and widgets want display;
        // watcher FocusIn/FocusOut will hide if focus actually leaves both windows.
        if (!this.poeWindow.isOnActiveTag || !this.shouldShowOverlay) {
          this.syncWindowVisibility();
        }
      } else {
        this.poeWindow.isActive = true;
        this.onGameActive();
      }
    }
  };

  private clearActivating = () => {
    this.isActivating = false;
    if (this.activationTimer) {
      clearTimeout(this.activationTimer);
      this.activationTimer = undefined;
    }
  };

  toggleActiveState = () => {
    this.isOverlayKeyUsed = true;
    if (this.isInteractable) {
      this.assertGameActive();
    } else {
      this.assertOverlayActive();
    }
  };

  updateOpts(
    overlayKey: string,
    windowTitle: string,
    hideOverlayOnBlur: boolean,
  ) {
    this.overlayKey = overlayKey;
    this.poeWindow.attach(this.window, windowTitle);
    this.hideOverlayOnBlur = hideOverlayOnBlur;
  }

  private handleExtraCommands = (
    event: Electron.Event,
    input: Electron.Input,
  ) => {
    if (input.type !== "keyDown") return;

    let { code, control: ctrlKey, shift: shiftKey, alt: altKey } = input;

    if (code.startsWith("Key")) {
      code = code.slice("Key".length);
    } else if (code.startsWith("Digit")) {
      code = code.slice("Digit".length);
    }

    if (shiftKey && altKey) code = `Shift + Alt + ${code}`;
    else if (ctrlKey && shiftKey) code = `Ctrl + Shift + ${code}`;
    else if (ctrlKey && altKey) code = `Ctrl + Alt + ${code}`;
    else if (altKey) code = `Alt + ${code}`;
    else if (ctrlKey) code = `Ctrl + ${code}`;
    else if (shiftKey) code = `Shift + ${code}`;

    switch (code) {
      case "Escape":
      case "Ctrl + W": {
        event.preventDefault();
        process.nextTick(this.assertGameActive);
        break;
      }
      case this.overlayKey: {
        event.preventDefault();
        process.nextTick(this.toggleActiveState);
        break;
      }
    }
  };

  private handleOverlayAttached = (hasAccess?: boolean) => {
    if (hasAccess === false) {
      this.logger.write(
        "error [Overlay] PoE2 is running with administrator rights",
      );

      dialog.showErrorBox(
        "PoE2 window - No access",
        // ----------------------
        "Path of Exile 2 is running with administrator rights.\n" +
          "\n" +
          "You need to restart Exiled Exchange 2 with administrator rights.",
      );
    } else {
      this.server.sendEventTo("broadcast", {
        name: "MAIN->OVERLAY::overlay-attached",
        payload: undefined,
      });
    }
    this.syncWindowVisibility();
  };

  private handleOverlayFocusLost = () => {
    if (!this.poeWindow.usesDwmBackend) return;
    if (this.isInteractable && !this.isActivating) {
      this.isInteractable = false;
      this.clearActivating();
      if (this.window && !this.window.isDestroyed()) {
        this.window.setIgnoreMouseEvents(true);
      }
      this.server.sendEventTo("broadcast", {
        name: "MAIN->OVERLAY::focus-change",
        payload: {
          game: false,
          overlay: false,
          usingHotkey: false,
        },
      });
      this.syncWindowVisibility();
    } else if (
      !this.poeWindow.targetHasFocus &&
      !this.poeWindow.overlayHasFocus
    ) {
      this.syncWindowVisibility();
    }
  };

  private handlePoeTagVisibilityChange = (isVisible: boolean) => {
    if (!this.poeWindow.usesDwmBackend) return;
    if (!isVisible) {
      this.isInteractable = false;
      this.clearActivating();
      if (this.window && !this.window.isDestroyed()) {
        this.window.setIgnoreMouseEvents(true);
      }
      this.server.sendEventTo("broadcast", {
        name: "MAIN->OVERLAY::focus-change",
        payload: {
          game: false,
          overlay: false,
          usingHotkey: false,
        },
      });
    }
    this.syncWindowVisibility();
  };

  private handlePoeWindowActiveChange = (isActive: boolean) => {
    if (isActive && this.isInteractable) {
      this.isInteractable = false;
      this.clearActivating();
    } else if (
      this.poeWindow.usesDwmBackend &&
      !isActive &&
      this.isInteractable &&
      !this.isActivating &&
      !this.poeWindow.targetHasFocus &&
      !this.poeWindow.overlayHasFocus
    ) {
      this.isInteractable = false;
      this.clearActivating();
      this.window?.setIgnoreMouseEvents(true);
    }
    this.server.sendEventTo("broadcast", {
      name: "MAIN->OVERLAY::focus-change",
      payload: {
        game: isActive,
        overlay: this.isInteractable,
        usingHotkey: this.isOverlayKeyUsed,
      },
    });
    this.isOverlayKeyUsed = false;
    this.syncWindowVisibility();
  };

  private syncWindowVisibility() {
    if (!this.window) return;

    if (this.poeWindow.usesDwmBackend) {
      const shouldBeVisible =
        this.poeWindow.isOnActiveTag &&
        (this.isInteractable ||
          (this.shouldShowOverlay && this.poeWindow.isActive));
      if (shouldBeVisible) {
        this.showOverlay();
      } else if (this.window.isVisible()) {
        this.window.setIgnoreMouseEvents(true);
        this.window.hide();
      }
      return;
    }

    if (!this.hideOverlayOnBlur) return;

    if (
      this.isInteractable ||
      (this.shouldShowOverlay && this.poeWindow.isActive)
    ) {
      this.showOverlay();
    } else if (this.window.isVisible()) {
      this.window.hide();
    }
  }

  private showOverlay() {
    if (!this.window) return;

    if (this.poeWindow.usesDwmBackend) {
      if (!this.poeWindow.isOnActiveTag) return;
      this.poeWindow.syncOverlayBounds();
      this.window.setIgnoreMouseEvents(!this.isInteractable);
      if (!this.window.isVisible()) {
        this.window.showInactive();
      } else {
        this.poeWindow.configureOverlay();
        this.poeWindow.raiseOverlay();
      }
      return;
    }

    if (this.window.isVisible() || !this.hideOverlayOnBlur) return;

    this.window.showInactive();
    this.window.setAlwaysOnTop(true, "screen-saver");
  }

  private onGameActive() {
    this.syncWindowVisibility();
  }

  private onOverlayActive() {
    this.showOverlay();
  }
}
