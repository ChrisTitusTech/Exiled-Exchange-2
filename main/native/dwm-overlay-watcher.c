#include <errno.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/select.h>
#include <unistd.h>

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xutil.h>

#define OVERLAY_TITLE "Exiled Exchange 2 Overlay"
#define MAX_MONITORS 32
#define MAX_TITLE_LEN 1024
#define MAX_LINE_LEN 2048

typedef struct {
  int x;
  int y;
  int width;
  int height;
  int active_tag;
} MonitorInfo;

typedef struct {
  int x;
  int y;
  unsigned int width;
  unsigned int height;
} Bounds;

static Display *dpy = NULL;
static Window root = None;
static int screen_num = 0;

static Atom ATOM_NET_ACTIVE_WINDOW = None;
static Atom ATOM_NET_CLIENT_LIST = None;
static Atom ATOM_NET_CURRENT_DESKTOP = None;
static Atom ATOM_NET_WM_DESKTOP = None;
static Atom ATOM_NET_WM_NAME = None;
static Atom ATOM_NET_WM_STATE = None;
static Atom ATOM_NET_WM_STATE_ABOVE = None;
static Atom ATOM_NET_WM_STATE_STAYS_ON_TOP = None;
static Atom ATOM_NET_WM_STATE_FULLSCREEN = None;
static Atom ATOM_NET_WM_WINDOW_TYPE = None;
static Atom ATOM_NET_WM_WINDOW_TYPE_COMBO = None;
static Atom ATOM_UTF8_STRING = None;
static Atom ATOM_DWM_MONITOR_DESKTOPS = None;
static Atom ATOM_DWM_CLIENT_INFO = None;
static Atom ATOM_DWM_TAG_UPDATE = None;

static Window overlay_win = None;
static Window target_win = None;
static Window active_win = None;
static char target_title[MAX_TITLE_LEN] = {0};

static bool has_emitted_state = false;
static Window last_emitted_target = None;
static Bounds last_emitted_bounds = {0, 0, 0, 0};
static bool last_emitted_fullscreen = false;
static bool last_emitted_on_active_tag = false;
static bool last_emitted_focused = false;
static bool last_emitted_overlay_focused = false;
static bool pending_activate = false;

static int x_error_handler(Display *display, XErrorEvent *event) {
  (void)display;
  if (event->error_code == BadWindow || event->error_code == BadDrawable ||
      event->error_code == BadMatch) {
    return 0;
  }
  return 0;
}

static void json_escape_print(const char *s) {
  putchar('"');
  for (; *s; s++) {
    unsigned char c = (unsigned char)*s;
    if (c == '"' || c == '\\') {
      putchar('\\');
      putchar(c);
    } else if (c >= 0x20) {
      putchar(c);
    }
  }
  putchar('"');
}

static void emit_error(const char *msg) {
  printf("{\"type\":\"error\",\"message\":");
  json_escape_print(msg);
  printf("}\n");
  fflush(stdout);
}

static void emit_detach(void) {
  printf("{\"type\":\"detach\"}\n");
  fflush(stdout);
  has_emitted_state = false;
  last_emitted_target = None;
  last_emitted_fullscreen = false;
  last_emitted_on_active_tag = false;
  last_emitted_focused = false;
  last_emitted_overlay_focused = false;
  pending_activate = false;
}

static void emit_window_state(const char *event_type, Window wid, Bounds bounds,
                              bool is_fullscreen, bool on_active_tag,
                              bool focused, bool overlay_focused) {
  printf("{\"type\":\"%s\",\"windowId\":%lu,\"bounds\":{\"x\":%d,\"y\":%d,"
         "\"width\":%u,\"height\":%u},\"isFullscreen\":%s,\"onActiveTag\":%s,"
         "\"focused\":%s,\"overlayFocused\":%s}\n",
         event_type, (unsigned long)wid, bounds.x, bounds.y, bounds.width,
         bounds.height, is_fullscreen ? "true" : "false",
         on_active_tag ? "true" : "false", focused ? "true" : "false",
         overlay_focused ? "true" : "false");
  fflush(stdout);
  has_emitted_state = true;
  last_emitted_target = wid;
  last_emitted_bounds = bounds;
  last_emitted_fullscreen = is_fullscreen;
  last_emitted_on_active_tag = on_active_tag;
  last_emitted_focused = focused;
  last_emitted_overlay_focused = overlay_focused;
}

static void init_atoms(void) {
  ATOM_NET_ACTIVE_WINDOW = XInternAtom(dpy, "_NET_ACTIVE_WINDOW", False);
  ATOM_NET_CLIENT_LIST = XInternAtom(dpy, "_NET_CLIENT_LIST", False);
  ATOM_NET_CURRENT_DESKTOP = XInternAtom(dpy, "_NET_CURRENT_DESKTOP", False);
  ATOM_NET_WM_DESKTOP = XInternAtom(dpy, "_NET_WM_DESKTOP", False);
  ATOM_NET_WM_NAME = XInternAtom(dpy, "_NET_WM_NAME", False);
  ATOM_NET_WM_STATE = XInternAtom(dpy, "_NET_WM_STATE", False);
  ATOM_NET_WM_STATE_ABOVE = XInternAtom(dpy, "_NET_WM_STATE_ABOVE", False);
  ATOM_NET_WM_STATE_STAYS_ON_TOP =
      XInternAtom(dpy, "_NET_WM_STATE_STAYS_ON_TOP", False);
  ATOM_NET_WM_STATE_FULLSCREEN =
      XInternAtom(dpy, "_NET_WM_STATE_FULLSCREEN", False);
  ATOM_NET_WM_WINDOW_TYPE = XInternAtom(dpy, "_NET_WM_WINDOW_TYPE", False);
  ATOM_NET_WM_WINDOW_TYPE_COMBO =
      XInternAtom(dpy, "_NET_WM_WINDOW_TYPE_COMBO", False);
  ATOM_UTF8_STRING = XInternAtom(dpy, "UTF8_STRING", False);
  ATOM_DWM_MONITOR_DESKTOPS = XInternAtom(dpy, "_DWM_MONITOR_DESKTOPS", False);
  ATOM_DWM_CLIENT_INFO = XInternAtom(dpy, "_DWM_CLIENT_INFO", False);
  ATOM_DWM_TAG_UPDATE = XInternAtom(dpy, "DWM_TAG_UPDATE", False);
}

static void configure_overlay_window(void) {
  if (overlay_win == None) {
    return;
  }

  XSetWindowAttributes attrs;
  attrs.override_redirect = True;
  XChangeWindowAttributes(dpy, overlay_win, CWOverrideRedirect, &attrs);

  Atom types[1] = {ATOM_NET_WM_WINDOW_TYPE_COMBO};
  XChangeProperty(dpy, overlay_win, ATOM_NET_WM_WINDOW_TYPE, XA_ATOM, 32,
                  PropModeReplace, (unsigned char *)types, 1);

  Atom states[2] = {ATOM_NET_WM_STATE_ABOVE, ATOM_NET_WM_STATE_STAYS_ON_TOP};
  XChangeProperty(dpy, overlay_win, ATOM_NET_WM_STATE, XA_ATOM, 32,
                  PropModeReplace, (unsigned char *)states, 2);

  XChangeProperty(dpy, overlay_win, ATOM_NET_WM_NAME, ATOM_UTF8_STRING, 8,
                  PropModeReplace, (const unsigned char *)OVERLAY_TITLE,
                  (int)strlen(OVERLAY_TITLE));
  XStoreName(dpy, overlay_win, OVERLAY_TITLE);
  XFlush(dpy);
}

static bool get_window_title(Window wid, char *buf, size_t buf_size) {
  if (wid == None || buf_size == 0) {
    return false;
  }
  buf[0] = '\0';

  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;

  if (XGetWindowProperty(dpy, wid, ATOM_NET_WM_NAME, 0,
                         (long)((buf_size + 3) / 4), False, AnyPropertyType,
                         &actual_type, &actual_format, &nitems, &bytes_after,
                         &prop) == Success &&
      prop != NULL) {
    if (actual_format == 8 && nitems > 0) {
      size_t copy_len = nitems < buf_size - 1 ? nitems : buf_size - 1;
      memcpy(buf, prop, copy_len);
      buf[copy_len] = '\0';
      XFree(prop);
      return true;
    }
    XFree(prop);
  }

  XTextProperty text_prop;
  if (XGetWMName(dpy, wid, &text_prop) && text_prop.value != NULL) {
    if (text_prop.format == 8 && text_prop.nitems > 0) {
      size_t len = (size_t)text_prop.nitems;
      size_t copy_len = len < buf_size - 1 ? len : buf_size - 1;
      memcpy(buf, text_prop.value, copy_len);
      buf[copy_len] = '\0';
      XFree(text_prop.value);
      return true;
    }
    XFree(text_prop.value);
  }

  return false;
}

static Window get_active_window(void) {
  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  Window win = None;

  if (XGetWindowProperty(dpy, root, ATOM_NET_ACTIVE_WINDOW, 0, 1, False,
                         XA_WINDOW, &actual_type, &actual_format, &nitems,
                         &bytes_after, &prop) == Success &&
      prop != NULL) {
    if (actual_type == XA_WINDOW && actual_format == 32 && nitems >= 1) {
      win = *(Window *)prop;
    }
    XFree(prop);
  }

  return win;
}

static bool window_is_self_or_descendant(Window candidate, Window ancestor) {
  if (candidate == None || ancestor == None || candidate == PointerRoot ||
      candidate == root) {
    return false;
  }
  Window cur = candidate;
  for (int depth = 0; depth < 32 && cur != None && cur != root; depth++) {
    if (cur == ancestor) {
      return true;
    }
    Window tree_root = None;
    Window parent = None;
    Window *children = NULL;
    unsigned int nchildren = 0;
    if (!XQueryTree(dpy, cur, &tree_root, &parent, &children, &nchildren)) {
      return false;
    }
    if (children) {
      XFree(children);
    }
    if (cur == tree_root) {
      break;
    }
    cur = parent;
  }
  return false;
}

static void get_focus_flags(Window target, bool on_active_tag,
                            bool *target_focused, bool *overlay_focused) {
  *target_focused = false;
  *overlay_focused = false;
  if (!on_active_tag || target == None) {
    return;
  }

  Window input_focus = None;
  int revert = RevertToNone;
  if (!XGetInputFocus(dpy, &input_focus, &revert)) {
    input_focus = None;
  }

  // Prefer actual X11 input focus because Proton/Wine windows (e.g. Path of
  // Exile 2) set WM_HINTS.input=False with WM_TAKE_FOCUS, so dwm-titus clears
  // _NET_ACTIVE_WINDOW even while XGetInputFocus points directly at the game.
  if (overlay_win != None &&
      window_is_self_or_descendant(input_focus, overlay_win)) {
    *overlay_focused = true;
    return;
  }
  if (window_is_self_or_descendant(input_focus, target)) {
    *target_focused = true;
    return;
  }
  if (active_win == target &&
      (input_focus == None || input_focus == PointerRoot ||
       input_focus == root)) {
    *target_focused = true;
  }
}

static bool get_window_bounds(Window wid, Bounds *out, bool *is_viewable) {
  XWindowAttributes wa;
  if (!XGetWindowAttributes(dpy, wid, &wa)) {
    return false;
  }
  if (is_viewable) {
    *is_viewable = (wa.map_state == IsViewable);
  }

  int dst_x = 0;
  int dst_y = 0;
  Window child = None;
  if (!XTranslateCoordinates(dpy, wid, root, 0, 0, &dst_x, &dst_y, &child)) {
    return false;
  }

  out->x = dst_x;
  out->y = dst_y;
  out->width = (unsigned int)(wa.width > 0 ? wa.width : 0);
  out->height = (unsigned int)(wa.height > 0 ? wa.height : 0);
  return true;
}

static bool get_is_fullscreen(Window wid) {
  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  bool is_fs = false;

  if (XGetWindowProperty(dpy, wid, ATOM_NET_WM_STATE, 0, 64, False, XA_ATOM,
                         &actual_type, &actual_format, &nitems, &bytes_after,
                         &prop) == Success &&
      prop != NULL) {
    if (actual_type == XA_ATOM && actual_format == 32) {
      Atom *states = (Atom *)prop;
      for (unsigned long i = 0; i < nitems; i++) {
        if (states[i] == ATOM_NET_WM_STATE_FULLSCREEN) {
          is_fs = true;
          break;
        }
      }
    }
    XFree(prop);
  }

  return is_fs;
}

static int get_monitors(MonitorInfo *monitors, int max_monitors) {
  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  int count = 0;

  if (XGetWindowProperty(dpy, root, ATOM_DWM_MONITOR_DESKTOPS, 0,
                         max_monitors * 5, False, XA_INTEGER, &actual_type,
                         &actual_format, &nitems, &bytes_after,
                         &prop) == Success &&
      prop != NULL) {
    if (actual_type == XA_INTEGER && actual_format == 32 && nitems >= 5) {
      long *vals = (long *)prop;
      count = (int)(nitems / 5);
      if (count > max_monitors) {
        count = max_monitors;
      }
      for (int i = 0; i < count; i++) {
        monitors[i].x = (int)vals[i * 5];
        monitors[i].y = (int)vals[i * 5 + 1];
        monitors[i].width = (int)vals[i * 5 + 2];
        monitors[i].height = (int)vals[i * 5 + 3];
        monitors[i].active_tag = (int)vals[i * 5 + 4];
      }
    }
    XFree(prop);
  }

  return count;
}

static bool get_dwm_client_info(Window wid, unsigned long *tag_mask,
                                long *mon_num) {
  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  bool ok = false;

  if (XGetWindowProperty(dpy, wid, ATOM_DWM_CLIENT_INFO, 0, 4, False,
                         XA_CARDINAL, &actual_type, &actual_format, &nitems,
                         &bytes_after, &prop) == Success &&
      prop != NULL) {
    if (actual_type == XA_CARDINAL && actual_format == 32 && nitems >= 3) {
      unsigned long *vals = (unsigned long *)prop;
      if (vals[0] >= 1) {
        *tag_mask = vals[1];
        *mon_num = (long)vals[2];
        ok = true;
      }
    }
    XFree(prop);
  }

  return ok;
}

static bool get_wm_desktop(Window wid, unsigned long *desktop_out) {
  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  bool ok = false;

  if (XGetWindowProperty(dpy, wid, ATOM_NET_WM_DESKTOP, 0, 1, False,
                         XA_CARDINAL, &actual_type, &actual_format, &nitems,
                         &bytes_after, &prop) == Success &&
      prop != NULL) {
    if (actual_type == XA_CARDINAL && actual_format == 32 && nitems >= 1) {
      *desktop_out = *(unsigned long *)prop;
      ok = true;
    }
    XFree(prop);
  }

  return ok;
}

static bool rects_intersect(Bounds a, int bx, int by, int bw, int bh) {
  if (a.width == 0 || a.height == 0 || bw <= 0 || bh <= 0) {
    return false;
  }
  long a_right = (long)a.x + (long)a.width;
  long a_bottom = (long)a.y + (long)a.height;
  long b_right = (long)bx + (long)bw;
  long b_bottom = (long)by + (long)bh;
  return a.x < b_right && a_right > bx && a.y < b_bottom && a_bottom > by;
}

static bool compute_on_active_tag(Window wid, Bounds bounds, bool is_viewable) {
  if (!is_viewable || bounds.width == 0 || bounds.height == 0) {
    return false;
  }

  MonitorInfo monitors[MAX_MONITORS];
  int mon_count = get_monitors(monitors, MAX_MONITORS);

  if (mon_count > 0) {
    int cx = bounds.x + (int)(bounds.width / 2);
    int cy = bounds.y + (int)(bounds.height / 2);
    int matched_mon = -1;

    for (int i = 0; i < mon_count; i++) {
      MonitorInfo m = monitors[i];
      if (cx >= m.x && cx < m.x + m.width && cy >= m.y && cy < m.y + m.height) {
        matched_mon = i;
        break;
      }
    }

    if (matched_mon < 0) {
      for (int i = 0; i < mon_count; i++) {
        MonitorInfo m = monitors[i];
        if (rects_intersect(bounds, m.x, m.y, m.width, m.height)) {
          matched_mon = i;
          break;
        }
      }
    }

    // In dwm-titus, showhide() moves clients on inactive tags to x = -2 * width.
    if (matched_mon < 0) {
      return false;
    }

    // Double-check tag membership only as a guard when client is not on a
    // sticky mask. Note that toggleview() can show multiple tags while
    // _DWM_MONITOR_DESKTOPS publishes only the lowest active tag index, so an
    // on-screen client inside its monitor rect is genuinely visible in dwm.
    unsigned long tag_mask = 0;
    long mon_num = -1;
    if (get_dwm_client_info(wid, &tag_mask, &mon_num)) {
      return tag_mask != 0;
    }
    unsigned long desktop = 0;
    if (get_wm_desktop(wid, &desktop)) {
      return true;
    }
    return true;
  }

  int sw = DisplayWidth(dpy, screen_num);
  int sh = DisplayHeight(dpy, screen_num);
  return rects_intersect(bounds, 0, 0, sw, sh);
}

static bool window_matches_target(Window wid) {
  if (wid == None || wid == overlay_win || target_title[0] == '\0') {
    return false;
  }
  char title[MAX_TITLE_LEN];
  if (!get_window_title(wid, title, sizeof(title))) {
    return false;
  }
  return strcmp(title, target_title) == 0;
}

static void unwatch_window(Window wid) {
  if (wid != None && wid != root && wid != overlay_win) {
    XSelectInput(dpy, wid, NoEventMask);
  }
}

static void watch_active_window(Window new_active) {
  if (active_win != new_active) {
    if (active_win != target_win) {
      unwatch_window(active_win);
    }
    active_win = new_active;
    if (active_win != None && active_win != target_win &&
        active_win != overlay_win) {
      XSelectInput(dpy, active_win, PropertyChangeMask);
    }
  }
}

static Window find_target_window(void) {
  if (active_win != None && window_matches_target(active_win)) {
    return active_win;
  }

  Atom actual_type = None;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *prop = NULL;
  Window found = None;

  if (XGetWindowProperty(dpy, root, ATOM_NET_CLIENT_LIST, 0, 4096, False,
                         XA_WINDOW, &actual_type, &actual_format, &nitems,
                         &bytes_after, &prop) == Success &&
      prop != NULL) {
    if (actual_type == XA_WINDOW && actual_format == 32) {
      Window *wins = (Window *)prop;
      for (unsigned long i = 0; i < nitems; i++) {
        if (window_matches_target(wins[i])) {
          found = wins[i];
          break;
        }
      }
    }
    XFree(prop);
  }

  return found;
}

static void evaluate_state(bool force_emit) {
  Window new_active = get_active_window();
  watch_active_window(new_active);

  if (target_win != None) {
    XWindowAttributes wa;
    if (!XGetWindowAttributes(dpy, target_win, &wa)) {
      target_win = None;
      emit_detach();
    } else if (!window_matches_target(target_win)) {
      if (target_win != active_win) {
        unwatch_window(target_win);
      } else {
        XSelectInput(dpy, target_win, PropertyChangeMask);
      }
      target_win = None;
      emit_detach();
    }
  }

  if (target_win == None) {
    Window candidate = find_target_window();
    if (candidate == None) {
      return;
    }

    target_win = candidate;
    XSelectInput(dpy, target_win,
                 PropertyChangeMask | StructureNotifyMask | FocusChangeMask);

    Bounds bounds = {0, 0, 0, 0};
    bool is_viewable = false;
    if (!get_window_bounds(target_win, &bounds, &is_viewable)) {
      unwatch_window(target_win);
      target_win = None;
      return;
    }

    bool is_fs = get_is_fullscreen(target_win);
    bool on_active_tag = compute_on_active_tag(target_win, bounds, is_viewable);
    bool focused = false;
    bool overlay_focused = false;
    get_focus_flags(target_win, on_active_tag, &focused, &overlay_focused);
    emit_window_state("attach", target_win, bounds, is_fs, on_active_tag,
                      focused, overlay_focused);
    return;
  }

  Bounds bounds = {0, 0, 0, 0};
  bool is_viewable = false;
  if (!get_window_bounds(target_win, &bounds, &is_viewable)) {
    target_win = None;
    emit_detach();
    return;
  }

  bool is_fs = get_is_fullscreen(target_win);
  bool on_active_tag = compute_on_active_tag(target_win, bounds, is_viewable);
  if (!on_active_tag) {
    pending_activate = false;
  }
  bool focused = false;
  bool overlay_focused = false;
  get_focus_flags(target_win, on_active_tag, &focused, &overlay_focused);

  bool changed = !has_emitted_state || last_emitted_target != target_win ||
                 last_emitted_bounds.x != bounds.x ||
                 last_emitted_bounds.y != bounds.y ||
                 last_emitted_bounds.width != bounds.width ||
                 last_emitted_bounds.height != bounds.height ||
                 last_emitted_fullscreen != is_fs ||
                 last_emitted_on_active_tag != on_active_tag ||
                 last_emitted_focused != focused ||
                 last_emitted_overlay_focused != overlay_focused;

  if (force_emit || changed) {
    emit_window_state("state", target_win, bounds, is_fs, on_active_tag,
                      focused, overlay_focused);
  }
}

static bool is_target_visible_now(void) {
  if (target_win == None) {
    return false;
  }
  Bounds bounds = {0, 0, 0, 0};
  bool is_viewable = false;
  if (!get_window_bounds(target_win, &bounds, &is_viewable)) {
    return false;
  }
  return compute_on_active_tag(target_win, bounds, is_viewable);
}

static void try_activate_overlay(void) {
  if (overlay_win == None || !is_target_visible_now()) {
    pending_activate = false;
    return;
  }
  XWindowAttributes wa;
  if (!XGetWindowAttributes(dpy, overlay_win, &wa)) {
    pending_activate = false;
    return;
  }
  configure_overlay_window();
  if (wa.map_state != IsViewable) {
    // Wait for Electron's XMapWindow on the other X11 connection to avoid BadMatch.
    pending_activate = true;
    return;
  }
  pending_activate = false;
  XRaiseWindow(dpy, overlay_win);
  XSetInputFocus(dpy, overlay_win, RevertToParent, CurrentTime);
  XFlush(dpy);
}

static void handle_command(const char *line) {
  if (strcmp(line, "quit") == 0) {
    exit(0);
  } else if (strcmp(line, "configure") == 0) {
    configure_overlay_window();
  } else if (strcmp(line, "raise") == 0) {
    if (overlay_win != None && is_target_visible_now()) {
      XRaiseWindow(dpy, overlay_win);
      XFlush(dpy);
    }
  } else if (strcmp(line, "activate") == 0) {
    try_activate_overlay();
  } else if (strcmp(line, "focus_target") == 0) {
    pending_activate = false;
    if (target_win != None && is_target_visible_now()) {
      XSetInputFocus(dpy, target_win, RevertToParent, CurrentTime);
      XFlush(dpy);
    }
  } else if (strncmp(line, "set_title ", 10) == 0) {
    const char *new_title = line + 10;
    size_t len = strlen(new_title);
    if (len >= sizeof(target_title)) {
      len = sizeof(target_title) - 1;
    }
    memcpy(target_title, new_title, len);
    target_title[len] = '\0';
    evaluate_state(false);
  } else if (strcmp(line, "refresh") == 0) {
    evaluate_state(true);
  }
}

static void handle_x_event(const XEvent *ev) {
  if (ev->type == DestroyNotify) {
    if (ev->xdestroywindow.window == target_win) {
      target_win = None;
      emit_detach();
      evaluate_state(false);
    }
    return;
  }

  if (ev->type == ConfigureNotify || ev->type == MapNotify ||
      ev->type == UnmapNotify) {
    Window win = ev->type == ConfigureNotify ? ev->xconfigure.window
                 : ev->type == MapNotify     ? ev->xmap.window
                                             : ev->xunmap.window;
    if (win == target_win) {
      evaluate_state(false);
    } else if (win == overlay_win && ev->type == MapNotify &&
               pending_activate) {
      try_activate_overlay();
    } else if (win == overlay_win && ev->type == UnmapNotify) {
      pending_activate = false;
    }
    return;
  }

  if (ev->type == FocusIn || ev->type == FocusOut) {
    if (ev->xfocus.window == target_win || ev->xfocus.window == overlay_win) {
      evaluate_state(false);
    }
    return;
  }

  if (ev->type == PropertyNotify) {
    const XPropertyEvent *pe = &ev->xproperty;
    if (pe->window == root &&
        (pe->atom == ATOM_NET_ACTIVE_WINDOW ||
         pe->atom == ATOM_NET_CLIENT_LIST ||
         pe->atom == ATOM_NET_CURRENT_DESKTOP ||
         pe->atom == ATOM_DWM_MONITOR_DESKTOPS ||
         pe->atom == ATOM_DWM_TAG_UPDATE)) {
      evaluate_state(false);
    } else if (pe->window == target_win &&
               (pe->atom == ATOM_NET_WM_NAME || pe->atom == XA_WM_NAME ||
                pe->atom == ATOM_NET_WM_STATE ||
                pe->atom == ATOM_NET_WM_DESKTOP ||
                pe->atom == ATOM_DWM_CLIENT_INFO)) {
      evaluate_state(false);
    } else if (pe->window == active_win &&
               (pe->atom == ATOM_NET_WM_NAME || pe->atom == XA_WM_NAME)) {
      evaluate_state(false);
    }
  }
}

static Window parse_window_id(const char *arg) {
  if (!arg || !arg[0] || arg[0] == '-' || strcmp(arg, "0") == 0 ||
      strcmp(arg, "none") == 0) {
    return None;
  }
  errno = 0;
  char *end = NULL;
  unsigned long val = strtoul(arg, &end, 0);
  if (errno == ERANGE || end == arg || *end != '\0') {
    return None;
  }
  return (Window)val;
}

int main(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "Usage: %s <overlayWindowId|0> <targetWindowTitle>\n",
            argv[0]);
    return 2;
  }

  overlay_win = parse_window_id(argv[1]);
  strncpy(target_title, argv[2], sizeof(target_title) - 1);
  target_title[sizeof(target_title) - 1] = '\0';

  dpy = XOpenDisplay(NULL);
  if (!dpy) {
    emit_error("Failed to open X11 display");
    return 1;
  }

  XSetErrorHandler(x_error_handler);
  screen_num = DefaultScreen(dpy);
  root = RootWindow(dpy, screen_num);
  init_atoms();

  configure_overlay_window();
  if (overlay_win != None) {
    XSelectInput(dpy, overlay_win, FocusChangeMask | StructureNotifyMask);
  }
  XSelectInput(dpy, root, PropertyChangeMask);
  evaluate_state(false);
  XFlush(dpy);

  int x11_fd = ConnectionNumber(dpy);
  char stdin_buf[MAX_LINE_LEN];
  size_t stdin_len = 0;
  bool discarding_line = false;

  while (true) {
    while (XPending(dpy) > 0) {
      XEvent ev;
      XNextEvent(dpy, &ev);
      handle_x_event(&ev);
    }
    XFlush(dpy);

    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(x11_fd, &rfds);
    FD_SET(STDIN_FILENO, &rfds);
    int max_fd = x11_fd > STDIN_FILENO ? x11_fd : STDIN_FILENO;

    int ready = select(max_fd + 1, &rfds, NULL, NULL, NULL);
    if (ready < 0) {
      if (errno == EINTR) {
        continue;
      }
      break;
    }

    if (FD_ISSET(STDIN_FILENO, &rfds)) {
      size_t avail = sizeof(stdin_buf) - stdin_len - 1;
      if (avail == 0) {
        discarding_line = true;
        stdin_len = 0;
        stdin_buf[0] = '\0';
        avail = sizeof(stdin_buf) - 1;
      }

      ssize_t n = read(STDIN_FILENO, stdin_buf + stdin_len, avail);
      if (n < 0) {
        if (errno == EINTR) {
          continue;
        }
        break;
      }
      if (n == 0) {
        break;
      }
      stdin_len += (size_t)n;
      stdin_buf[stdin_len] = '\0';

      char *line_start = stdin_buf;
      if (discarding_line) {
        char *nl = strchr(line_start, '\n');
        if (!nl) {
          stdin_len = 0;
          stdin_buf[0] = '\0';
          continue;
        }
        discarding_line = false;
        line_start = nl + 1;
      }

      char *nl = NULL;
      while ((nl = strchr(line_start, '\n')) != NULL) {
        *nl = '\0';
        size_t l = strlen(line_start);
        if (l > 0 && line_start[l - 1] == '\r') {
          line_start[l - 1] = '\0';
        }
        handle_command(line_start);
        line_start = nl + 1;
      }

      size_t remaining = strlen(line_start);
      if (remaining > 0 && line_start != stdin_buf) {
        memmove(stdin_buf, line_start, remaining);
      }
      stdin_len = remaining;
      stdin_buf[stdin_len] = '\0';
    }
  }

  XCloseDisplay(dpy);
  return 0;
}
