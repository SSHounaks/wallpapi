import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Graphene from 'gi://Graphene';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as lib from './lib.js';
import {HiddenWindows} from './windowfilter.js';

// The renderer publishes its identity in the window title so we can find it
// again without relying on pids.
const TITLE_PREFIX = '@io.github.shalnark.wallpapi.Renderer!';
const POSTER_TIMEOUT_MS = 8000;
const FIND_INTERVAL_MS = 50;
// How long to wait for Mutter to map the window before minimizing it anyway,
// so a window is never left sitting on the desktop.
const MAP_WAIT_MS = 2000;
// How long to wait for the renderer to produce its first frame. Until then the
// wallpaper is left as the poster, so a video that never starts costs nothing.
const START_TIMEOUT_MS = 8000;
const RENDERER_SCRIPT = GLib.build_filenamev([
    GLib.path_get_dirname(Gio.File.new_for_uri(import.meta.url).get_path()),
    'renderer.js',
]);

const warned = new Set();

function warnOnce(key, message) {
    if (warned.has(key))
        return;
    warned.add(key);
    print(`Wallpapi: ${message}`);
}

function removeQuietly(file) {
    try {
        if (file.query_exists(null))
            file.delete(null);
    } catch (unused) {
    }
}

export function posterPathFor(videoPath) {
    return lib.thumbnailCachePath(videoPath, 640, 360);
}

export function posterExists(videoPath) {
    const path = posterPathFor(videoPath);
    if (!path)
        return false;
    return Gio.File.new_for_path(path).query_exists(null);
}

// The renderer is a separate process: all decoding happens there, never on the
// shell's main loop.
function spawnRenderer(args) {
    const gjs = GLib.find_program_in_path('gjs');
    if (!gjs)
        return null;
    if (!GLib.file_test(RENDERER_SCRIPT, GLib.FileTest.EXISTS))
        return null;
    try {
        // The renderer's own messages are left on stderr so they land in the
        // journal next to the shell's, which is the only way to see why a
        // video is not playing.
        return Gio.Subprocess.new([gjs, '-m', RENDERER_SCRIPT, ...args],
            Gio.SubprocessFlags.NONE);
    } catch (unused) {
        return null;
    }
}

// Never wait on the process: this runs on the shell's main loop and blocking
// it would freeze the session.
export function extractPosterAsync(videoPath, callback) {
    const out = posterPathFor(videoPath);
    if (!out) {
        callback(null);
        return;
    }
    const target = Gio.File.new_for_path(out);
    if (target.query_exists(null)) {
        callback(out);
        return;
    }

    try {
        const parent = target.get_parent();
        if (parent && !parent.query_exists(null))
            parent.make_directory_with_parents(null);
    } catch (unused) {
        callback(null);
        return;
    }

    // The renderer writes a PNG, and the cache path ends in .img, so write next
    // to it and move it into place.
    const tmp = `${out}.png`;
    const tmpFile = Gio.File.new_for_path(tmp);
    removeQuietly(tmpFile);

    const proc = spawnRenderer(['--poster', videoPath, tmp]);
    if (!proc) {
        callback(null);
        return;
    }

    let settled = false;
    const finish = ok => {
        if (settled)
            return;
        settled = true;
        GLib.Source.remove(timer);
        if (!ok) {
            removeQuietly(tmpFile);
            callback(null);
            return;
        }
        try {
            if (target.query_exists(null))
                target.delete(null);
            tmpFile.move(target, Gio.FileCopyFlags.OVERWRITE, null, null);
        } catch (unused) {
            removeQuietly(tmpFile);
            callback(null);
            return;
        }
        callback(target.query_exists(null) ? out : null);
    };

    const timer = GLib.timeout_add(
        GLib.PRIORITY_DEFAULT, POSTER_TIMEOUT_MS, () => {
            try {
                proc.force_exit();
            } catch (unused) {
            }
            finish(false);
            return GLib.SOURCE_REMOVE;
        });

    proc.wait_check_async(null, (source, res) => {
        let ok = false;
        try {
            ok = source.wait_check_finish(res);
        } catch (unused) {
            ok = false;
        }
        finish(ok);
    });
}

function backgroundActorFor(monitorIndex) {
    const managers = Main.layoutManager._bgManagers;
    if (!managers || !managers.length)
        return null;
    const manager = managers[monitorIndex] ?? managers[0];
    return manager?.backgroundActor ?? null;
}

export class VideoWallpaper {
    constructor(settings) {
        this._settings = settings;
        this._proc = null;
        this._path = null;
        this._pid = 0;
        this._source = null;
        this._clone = null;
        this._container = null;
        this._background = null;
        this._monitor = 0;
        this._minimized = false;
        this._window = null;
        this._titleId = 0;
        this._minimizedId = 0;
        this._sourceSizeId = 0;
        this._fitting = false;
        this._fittedWidth = 0;
        this._fittedHeight = 0;
        this._findId = 0;
        this._hidden = new HiddenWindows(TITLE_PREFIX);
    }

    get currentPath() {
        return this._path;
    }

    isPlaying(path) {
        return !!this._proc && this._path === path;
    }

    start(path) {
        this.stop();
        const cap = this._settings
            ? this._settings.get_int('video-max-fps')
            : lib.VIDEO_FPS_CAP_OFF;
        const fit = this._settings
            ? this._settings.get_int('video-content-fit')
            : lib.CONTENT_FIT_CONTAIN;
        // Installed before the renderer starts, so the window is never listed
        // by the shell, not even for its first frame.
        this._hidden.enable();
        // A fresh token so this renderer is only ever matched against its own
        // window, even if an earlier one is still on its way out.
        this._token = GLib.uuid_string_random();
        this._mapDeadline = GLib.get_monotonic_time() + MAP_WAIT_MS * 1000;
        const args = ['--token', this._token, '--content-fit', `${fit}`];
        if (cap > 0)
            args.push('--max-fps', `${cap}`);
        args.push(path);
        const proc = spawnRenderer(args);
        if (!proc)
            return false;
        this._proc = proc;
        this._path = path;
        this._pid = proc.get_identifier();
        this._deadline = GLib.get_monotonic_time() + START_TIMEOUT_MS * 1000;
        this._findId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, FIND_INTERVAL_MS, () => this._tick());
        return true;
    }

    _tick() {
        if (!this._proc) {
            this._findId = 0;
            return GLib.SOURCE_REMOVE;
        }

        // Hide the renderer window as soon as it exists, the way Hanabi does on
        // its 'shown' signal. Minimizing only once frames are flowing would
        // leave a live video window sitting on the desktop, and the minimize
        // animation then plays in plain sight.
        // Only the first sighting is looked up: once the window is hidden from
        // the shell it is gone from get_window_actors, so it has to be held on
        // to from here on.
        if (!this._actor)
            this._actor = this._findActor();
        if (this._actor) {
            const win = this._actor.get_meta_window();
            // Minimize only once Mutter has actually mapped the window, which
            // is what Hanabi's 'shown' handler waits for. Minimizing a window
            // that was never mapped leaves it unmapped for good: its frame
            // clock never starts, so it never paints a frame, and the shell's
            // clone is stuck on whatever texture it had.
            const mapped = this._actor.visible && this._actor.is_mapped();
            const now = GLib.get_monotonic_time();
            const expired = this._mapDeadline > 0 && now > this._mapDeadline;
            if (!this._minimized && (mapped || expired))
                this._minimize(win);
            // Take it out of the dock, the overview and Alt+Tab at the same
            // moment we minimize it. Waiting until the clone is attached left
            // the renderer sitting in the dock in the meantime.
            if (!this._hiddenTidied) {
                this._hidden.add(win);
                this._hidden.refresh(win);
                this._hiddenTidied = true;
            }
        }

        if (this._attach()) {
            this._findId = 0;
            return GLib.SOURCE_REMOVE;
        }
        if (GLib.get_monotonic_time() > this._deadline) {
            this._findId = 0;
            warnOnce('timeout', 'renderer produced no frames, ' +
                'keeping the poster instead');
            this.stop();
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    }

    // Windows are told apart by the token handed to the renderer, not by pid:
    // the window's pid does not match the spawned process, and when wallpapers
    // are swapped quickly the previous renderer is still shutting down with the
    // same title, so latching onto that one leaves the new video blank.
    _findActor() {
        for (const actor of this._hidden.allWindowActors()) {
            const win = actor.get_meta_window();
            if (!win)
                continue;
            try {
                const title = win.get_title();
                if (title?.startsWith(TITLE_PREFIX) &&
                    title.includes(this._token))
                    return actor;
            } catch (unused) {
            }
        }
        return null;
    }

    // The renderer publishes its state as JSON in the window title, which
    // includes the real frame size. A minimized window actor does not report
    // that reliably, and the video would then be fitted to the wrong shape.
    _stateOf(win) {
        try {
            const title = win.get_title();
            if (!title?.startsWith(TITLE_PREFIX))
                return null;
            const json = title.slice(TITLE_PREFIX.length).split('|')[0];
            return JSON.parse(json);
        } catch (unused) {
            return null;
        }
    }

    _isStreaming(win) {
        try {
            return !!win.get_title()?.includes('|playing');
        } catch (unused) {
            return false;
        }
    }

    _attach() {
        if (this._clone)
            return true;
        if (!this._actor)
            this._actor = this._findActor();
        const actor = this._actor;
        if (!actor)
            return false;

        const win = actor.get_meta_window();
        // Only clone once the renderer is actually pushing frames. Cloning
        // earlier mirrors an empty window, which paints black over the desktop.
        if (!this._isStreaming(win))
            return false;
        const monitor = this._monitorOf(win);
        const background = backgroundActorFor(monitor);
        if (!background) {
            warnOnce('no-background', 'no background actor to attach to');
            return false;
        }

        try {
            this._clone = new Clutter.Clone({
                source: actor,
                pivot_point: new Graphene.Point({x: 0.5, y: 0.5}),
            });
            this._container = new St.Widget({
                reactive: false,
                can_focus: false,
                track_hover: false,
                x_expand: true,
                y_expand: true,
            });
            // The container is sized to the renderer window and the clone
            // expands to fill it, which is how the clone ends up with exactly
            // the source's allocation. (A FixedLayout would leave the clone
            // unallocated, and it would then never be painted at all.)
            this._clone.x_expand = true;
            this._clone.y_expand = true;
            this._container.add_child(this._clone);
            background.add_child(this._container);
            this._source = actor;
            this._background = background;
            this._monitor = monitor;
            this._window = win;
            this._fittedWidth = 0;
            this._fittedHeight = 0;
            this._fitToBackground();
            this._container.connect('notify::size',
                () => this._fitToBackground());
            this._clone.connect('notify::size',
                () => this._fitToBackground());
            this._titleId = win.connect_after('notify::title', () =>
                this._fitToBackground());
            // Mutter clamps the window after the fact, so the actor can shrink
            // below what the renderer asked for. Without this the clone keeps
            // the requested size and no longer matches its source.
            this._sourceSizeId = this._source.connect_after('notify::size',
                () => this._fitToBackground());
            print(`Wallpapi: video attached to background (pid=${this._pid})`);
        } catch (e) {
            lib.logError(e);
            this._clone = null;
            this._container = null;
            return false;
        }
        return true;
    }

    // The renderer window has to be unmapped, otherwise it sits on top of the
    // desktop and swallows clicks meant for it. Minimizing keeps it streaming:
    // the renderer draws into a Gdk.Paintable, which keeps producing frames
    // whether or not the window is mapped.
    _minimize(win) {
        this._minimized = true;
        try {
            win.minimize();
        } catch (unused) {
            warnOnce('minimize', 'could not minimize the renderer window');
        }
        // Event driven, the way Hanabi does it: if the window ever comes back
        // un-minimized, put it away again instead of polling for it.
        this._minimizedId = win.connect_after('notify::minimized', () => {
            if (this._minimized && !win.minimized) {
                try {
                    win.minimize();
                } catch (unused) {
                }
            }
        });

        // Mutter unmaps asynchronously, so a window it already counts as
        // minimized can still be on screen for a moment. This is the only case
        // worth forcing: unminimizing a window that is not minimized would map
        // it again, and the remap stops the frame clock, which is what freezes
        // the clone.
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
            const actor = this._actor;
            if (this._minimized && win.minimized && actor?.visible) {
                try {
                    win.unminimize();
                    win.minimize();
                } catch (unused) {
                }
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    // The clone must be exactly the size of the window it mirrors.
    //
    // Clutter reports the source's paint volume as the clone's own, so a clone
    // that is a different size from its source is culled against the source
    // bounds and only part of the scaled picture is painted, which shows up as
    // a small video in the middle of the screen. The renderer therefore sizes
    // its window to cover the monitor, and the clone copies that size exactly;
    // the monitor itself crops whatever hangs over the edges.
    _fitToBackground() {
        const clone = this._clone;
        const container = this._container;
        const source = this._source;
        if (!clone || !container || !source)
            return;

        let targetWidth = 0;
        let targetHeight = 0;
        try {
            const geometry = global.display.get_monitor_geometry(this._monitor);
            targetWidth = geometry.width;
            targetHeight = geometry.height;
        } catch (unused) {
        }
        if (targetWidth <= 0 || targetHeight <= 0) {
            targetWidth = container.get_width();
            targetHeight = container.get_height();
        }
        if (targetWidth <= 0 || targetHeight <= 0)
            return;

        // Prefer what the renderer published, then the live actor, so the clone
        // and the window always agree.
        const state = this._stateOf(this._window);
        let width = 0;
        let height = 0;
        if (state && state.width > 0 && state.height > 0) {
            width = state.width;
            height = state.height;
        } else {
            width = source.get_width();
            height = source.get_height();
        }
        // The live actor is the authority: it knows what Mutter actually
        // granted, which can be less than we asked for.
        if (source.get_width() > 0 && source.get_height() > 0 &&
            (width <= 0 || height <= 0 ||
             source.get_width() !== width || source.get_height() !== height)) {
            width = source.get_width();
            height = source.get_height();
        }
        if (width <= 0 || height <= 0) {
            // The window has no size yet; retry on the next notification.
            container.set_size(targetWidth, targetHeight);
            clone.set_size(targetWidth, targetHeight);
            return;
        }

        if (this._fitting)
            return;
        this._fitting = true;
        try {
            // Mutter clamped the window to the work area, so the video is laid
            // out over the work area: centred, and sitting at the bottom, which
            // puts any shortfall behind the top panel.
            container.set_size(width, height);
            container.set_position(Math.round((targetWidth - width) / 2),
                Math.max(0, targetHeight - height));
            clone.set_size(width, height);
        } finally {
            this._fitting = false;
        }
        if (this._fittedWidth !== width || this._fittedHeight !== height) {
            this._fittedWidth = width;
            this._fittedHeight = height;
            print(`Wallpapi: video mirror ${width}x${height} ` +
                `on ${targetWidth}x${targetHeight} ` +
                `(source ${source.get_width()}x${source.get_height()})`);
        }
    }

    _monitorOf(win) {
        try {
            const index = win.get_monitor();
            if (index >= 0)
                return index;
        } catch (unused) {
        }
        return Main.layoutManager.primaryIndex ?? 0;
    }

    stop() {
        if (this._findId) {
            GLib.Source.remove(this._findId);
            this._findId = 0;
        }
        this._hidden.disable();
        if (this._container) {
            this._container.destroy();
            this._container = null;
        }
        if (this._minimizedId) {
            try {
                this._window?.disconnect(this._minimizedId);
            } catch (unused) {
            }
            this._minimizedId = 0;
        }
        if (this._titleId) {
            try {
                this._window.disconnect(this._titleId);
            } catch (unused) {
            }
            this._titleId = 0;
        }
        if (this._sourceSizeId) {
            try {
                this._source.disconnect(this._sourceSizeId);
            } catch (unused) {
            }
            this._sourceSizeId = 0;
        }
        this._window = null;
        this._actor = null;
        this._clone = null;
        this._source = null;
        this._background = null;
        this._minimized = false;
        if (this._proc) {
            try {
                this._proc.force_exit();
            } catch (unused) {
            }
            this._proc = null;
        }
        this._path = null;
        this._pid = 0;
    }
}
