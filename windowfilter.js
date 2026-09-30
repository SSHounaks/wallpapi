import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Workspace from 'resource:///org/gnome/shell/ui/workspace.js';
import * as WorkspaceThumbnail from
    'resource:///org/gnome/shell/ui/workspaceThumbnail.js';

// The player is a real toplevel, so the shell would otherwise list it in the
// dock, in Alt+Tab, in the overview and in its app model. Filtering it out of
// those views is what keeps the desktop looking normal. Same idea as the
// window hiding in DING and Hanabi, written from scratch here.
export class HiddenWindows {
    // Windows can also be hidden by title, which is what makes this work at
    // all: the filter is installed before the renderer window exists, so the
    // shell never lists it even for its first frame. Matching a window
    // reference would leave a window in the dock until we had seen it.
    constructor(titlePrefix) {
        this._titlePrefix = titlePrefix ?? null;
        this._hidden = new Set();
        this._saved = [];
        this._originals = new Map();
        this._enabled = false;
    }

    has(win) {
        return this._isHidden(win);
    }

    _isHidden(win) {
        if (!win)
            return false;
        if (this._hidden.has(win))
            return true;
        if (!this._titlePrefix)
            return false;
        try {
            return !!win.get_title()?.startsWith(this._titlePrefix);
        } catch (unused) {
            return false;
        }
    }

    add(win) {
        if (win)
            this._hidden.add(win);
    }

    remove(win) {
        this._hidden.delete(win);
    }

    _patch(target, method, make) {
        if (!target || typeof target[method] !== 'function')
            return;
        const original = target[method];
        this._saved.push([target, method, original]);
        this._originals.set(method, original);
        target[method] = make(original);
    }

    enable() {
        if (this._enabled)
            return;
        this._enabled = true;
        const isHidden = win => this._isHidden(win);


        // Shell.Global.prototype, not the global object: global is a proxy and
        // assigning to it would shadow rather than replace the real method.
        this._patch(Shell.Global.prototype, 'get_window_actors',
            original => function (...args) {
                return original.apply(this, args)
                    .filter(actor => !isHidden(actor.meta_window));
            });

        this._patch(Meta.Display.prototype, 'get_tab_list',
            original => function (...args) {
                return original.apply(this, args).filter(w => !isHidden(w));
            });

        this._patch(Workspace.Workspace.prototype, '_isOverviewWindow',
            original => function (win) {
                if (isHidden(win))
                    return false;
                return original.call(this, win);
            });

        this._patch(WorkspaceThumbnail.WorkspaceThumbnail.prototype,
            '_isOverviewWindow', original => function (win) {
                if (isHidden(win))
                    return false;
                return original.call(this, win);
            });

        // The renderer is kept out of the dock by the app/window count
        // filters below, not by handing back a null app: windowAttentionHandler
        // dereferences the result of get_window_app without a null check, and
        // every time the renderer restarts a fresh window demands attention, so
        // a null here logged a JS error each time. The real app is returned;
        // it simply reports zero windows, so nothing lists it.

        this._patch(Shell.App.prototype, 'get_windows',
            original => function (...args) {
                return original.apply(this, args).filter(w => !isHidden(w));
            });

        this._patch(Shell.App.prototype, 'get_n_windows',
            unused => function () {
                return this.get_windows().length;
            });

        this._patch(Shell.AppSystem.prototype, 'get_running',
            original => function (...args) {
                return original.apply(this, args)
                    .filter(app => app.get_n_windows() > 0);
            });
    }

    // Every window, including the ones being hidden. The filter removes the
    // renderer from get_window_actors, so looking it up again has to go
    // through the unpatched implementation.
    allWindowActors() {
        const original = this._originals.get('get_window_actors');
        if (!original)
            return global.get_window_actors();
        return original.apply(global, []);
    }

    // The unpatched implementation, needed to resolve things we are about to
    // hide.
    original(method) {
        return this._originals.get(method) ?? null;
    }

    // The dash and Alt+Tab may already have listed the window before it was
    // hidden, so ask the shell to rebuild those views.
    refresh(win) {
        // Tell the app system the app lost its window, which is what makes the
        // dash drop the icon.
        try {
            // get_window_app is not patched any more, so ask for the real app
            // and tell the dash its window count changed.
            const app = Shell.WindowTracker.get_default().get_window_app(win);
            if (app) {
                app.emit('windows-changed');
                Shell.AppSystem.get_default().emit('app-state-changed', app);
            }
        } catch (unused) {
        }
        try {
            Main.layoutManager.emit('monitors-changed');
        } catch (unused) {
        }
        try {
            global.display.emit('workareas-changed');
        } catch (unused) {
        }
    }

    disable() {
        for (const [target, method, original] of this._saved)
            target[method] = original;
        this._saved = [];
        this._originals.clear();
        this._hidden.clear();
        this._enabled = false;
    }
}
