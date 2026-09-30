import Gtk from 'gi://Gtk';
import Adw from 'gi://Adw';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as lib from './lib.js';
import * as themes from './themes.js';

export default class WallpapiExtensionPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();

        const page = new Adw.PreferencesPage();
        window.add(page);

        const folderGroup = new Adw.PreferencesGroup({
            title: 'Wallpaper folder',
        });
        page.add(folderGroup);

        const entry = new Adw.EntryRow({
            title: 'Folder path',
        });
        entry.text = settings.get_string('folder') ?? '';
        folderGroup.add(entry);

        const browse = new Gtk.Button({
            label: 'Browse…',
            valign: Gtk.Align.CENTER,
        });
        browse.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({
                title: 'Choose wallpaper folder',
            });
            dialog.select_folder(window, null, (dlg, res) => {
                try {
                    const file = dialog.select_folder_finish(res);
                    entry.text = file.get_path();
                    settings.set_string('folder', file.get_path());
                } catch (unused) {
                }
            });
        });
        entry.add_suffix(browse);

        const statusGroup = new Adw.PreferencesGroup();
        page.add(statusGroup);

        const statusRow = new Adw.ActionRow({
            title: 'Checking folder…',
        });
        statusGroup.add(statusRow);

        const refreshStatus = () => {
            const validation = lib.validateFolder(entry.text);
            switch (validation.reason) {
            case 'empty':
                statusRow.title = 'No folder set yet';
                statusRow.subtitle = 'Pick the folder with the Browse button or type a path.';
                statusRow.icon_name = 'dialog-information-symbolic';
                break;
            case 'not-found':
                statusRow.title = 'Folder does not exist';
                statusRow.subtitle = `${lib.expandPath(entry.text)}`;
                statusRow.icon_name = 'dialog-error-symbolic';
                break;
            case 'no-images':
                statusRow.title = 'No images found';
                statusRow.subtitle = `No supported images in ${lib.expandPath(entry.text)}`;
                statusRow.icon_name = 'dialog-warning-symbolic';
                break;
            default:
                statusRow.title = `${validation.count} wallpaper${validation.count === 1 ? '' : 's'} collected`;
                statusRow.subtitle = lib.expandPath(entry.text);
                statusRow.icon_name = 'emblem-default-symbolic';
                break;
            }
        };

        let debounceId = 0;
        entry.connect('changed', row => {
            settings.set_string('folder', row.text.trim());
            if (debounceId)
                GLib.source_remove(debounceId);
            statusRow.title = 'Checking folder…';
            debounceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 250, () => {
                debounceId = 0;
                refreshStatus();
                return GLib.SOURCE_REMOVE;
            });
        });
        refreshStatus();

        const optionsGroup = new Adw.PreferencesGroup();
        page.add(optionsGroup);

        const subfoldersRow = new Adw.SwitchRow({
            title: 'Include subfolders',
            subtitle: 'Also list image files inside nested folders.',
        });
        subfoldersRow.active = settings.get_boolean('include-subfolders');
        subfoldersRow.connect('notify::active', () =>
            settings.set_boolean('include-subfolders', subfoldersRow.active));
        optionsGroup.add(subfoldersRow);

        const themeRow = new Adw.ComboRow({
            title: 'Picker style',
            subtitle: 'How the picker presents wallpapers.',
        });
        const themeModel = new Gtk.StringList();
        for (const t of themes.THEMES)
            themeModel.append(t.label);
        themeRow.model = themeModel;
        themeRow.selected = settings.get_int('picker-theme');
        themeRow.connect('notify::selected', () =>
            settings.set_int('picker-theme', themeRow.selected));
        optionsGroup.add(themeRow);

        const videoGroup = new Adw.PreferencesGroup();
        page.add(videoGroup);

        const videoRow = new Adw.ExpanderRow({
            title: 'Video wallpapers',
            subtitle: 'Looking for GStreamer decoders...',
        });
        videoGroup.add(videoRow);

        const showVideoRow = new Adw.SwitchRow({
            title: 'Show video files in the picker',
            subtitle: 'Requires GStreamer with a video decoder. Nothing is installed for you.',
        });
        showVideoRow.active = settings.get_boolean('enable-video');
        showVideoRow.connect('notify::active', () =>
            settings.set_boolean('enable-video', showVideoRow.active));
        videoRow.add_row(showVideoRow);

        const setVideoStatus = () => {
            const state = settings.get_string('gst-state');
            const version = settings.get_string('gst-version');
            const found = state === lib.GST_STATE_READY;
            videoRow.sensitive = found;
            if (found) {
                videoRow.subtitle = version
                    ? `GStreamer ${version} detected`
                    : 'GStreamer decoders detected';
            } else if (state === lib.GST_STATE_MISSING) {
                videoRow.subtitle =
                    'no GStreamer video decoder found, so video wallpapers are unavailable';
            } else {
                videoRow.subtitle = 'Looking for GStreamer decoders...';
            }
        };

        // Cap on playback frame rate. Every decoded frame is uploaded as a
        // texture, so high frame rates cost real CPU.
        const capValues = [
            lib.VIDEO_FPS_CAP_OFF, 24, 30, 60, 120,
        ];
        const capRow = new Adw.ComboRow({
            title: 'Maximum frame rate',
            subtitle: 'Lower this if video wallpapers make the desktop busy. ' +
                'Videos are never sped up.',
        });
        const capModel = new Gtk.StringList();
        for (const value of capValues) {
            capModel.append(value === lib.VIDEO_FPS_CAP_OFF
                ? 'Follow the video'
                : `${value} fps`);
        }
        capRow.model = capModel;
        capRow.selected = Math.max(0, capValues.indexOf(
            settings.get_int('video-max-fps')));
        capRow.connect('notify::selected', () => {
            const value = capValues[capRow.selected];
            if (value !== undefined)
                settings.set_int('video-max-fps', value);
        });
        videoRow.add_row(capRow);

        // How the video is fitted to the screen. Done inside the renderer
        // window, which is always the size of the monitor.
        const fitValues = [
            lib.CONTENT_FIT_CONTAIN, lib.CONTENT_FIT_COVER, lib.CONTENT_FIT_FILL,
        ];
        const fitRow = new Adw.ComboRow({
            title: 'Fill the screen',
            subtitle: 'Letterbox keeps the whole video, fill crops, ' +
                'stretch distorts it.',
        });
        const fitModel = new Gtk.StringList();
        for (const value of fitValues)
            fitModel.append(lib.contentFitLabel(value));
        fitRow.model = fitModel;
        fitRow.selected = Math.max(0,
            fitValues.indexOf(settings.get_int('video-content-fit')));
        fitRow.connect('notify::selected', () => {
            const value = fitValues[fitRow.selected];
            if (value !== undefined)
                settings.set_int('video-content-fit', value);
        });
        videoRow.add_row(fitRow);

        setVideoStatus();
        settings.connect('changed::gst-state', setVideoStatus);
        settings.connect('changed::gst-version', setVideoStatus);

        const polaroidGroup = new Adw.PreferencesGroup({
            title: 'Polaroid board',
            description: 'Only used by the Polaroid picker style.',
        });
        page.add(polaroidGroup);

        const polaroidColsRow = new Adw.SpinRow({
            title: 'Columns per row',
            adjustment: new Gtk.Adjustment({
                lower: 2,
                upper: 10,
                step_increment: 1,
                value: settings.get_int('picker-polaroid-cols'),
            }),
            hexpand: true,
        });
        polaroidColsRow.connect('notify::value', () => {
            settings.set_int('picker-polaroid-cols', Math.round(polaroidColsRow.value));
        });
        polaroidGroup.add(polaroidColsRow);

        const polaroidRowsRow = new Adw.SpinRow({
            title: 'Rows visible',
            adjustment: new Gtk.Adjustment({
                lower: 1,
                upper: 4,
                step_increment: 1,
                value: settings.get_int('picker-polaroid-rows'),
            }),
            hexpand: true,
        });
        polaroidRowsRow.connect('notify::value', () => {
            settings.set_int('picker-polaroid-rows', Math.round(polaroidRowsRow.value));
        });
        polaroidGroup.add(polaroidRowsRow);

        const previewRow = new Adw.SwitchRow({
            title: 'Instant preview',
            subtitle: 'Apply the focused wallpaper live while browsing; the previous ' +
                'wallpaper is restored when the picker closes without choosing.',
        });
        previewRow.active = settings.get_boolean('instant-preview');
        previewRow.connect('notify::active', () =>
            settings.set_boolean('instant-preview', previewRow.active));
        optionsGroup.add(previewRow);
        const trayRow = new Adw.SwitchRow({
            title: 'Show tray icon',
            subtitle: 'Whether the indicator that opens the wallpaper picker appears in the top panel.',
            active: settings.get_boolean('show-tray-icon'),
        });
        trayRow.connect('notify::active', () =>
            settings.set_boolean('show-tray-icon', trayRow.active));
        optionsGroup.add(trayRow);
        const fileNameRow = new Adw.SwitchRow({
            title: 'Show file names on image items',
            subtitle: 'Display the file name as a caption below each image item (non-omarchy themes).',
            active: settings.get_boolean('show-file-name'),
        });
        fileNameRow.connect('notify::active', () =>
            settings.set_boolean('show-file-name', fileNameRow.active));
        optionsGroup.add(fileNameRow);

        const shortcutGroup = new Adw.PreferencesGroup({
            title: 'Keyboard shortcut',
        });
        page.add(shortcutGroup);

        const shortcutRow = new Adw.EntryRow({
            title: 'Show picker',
        });
        const [binding] = settings.get_strv('show-picker');
        shortcutRow.text = binding ?? '';
        shortcutRow.connect('changed', row => {
            const value = row.text.trim();
            settings.set_strv('show-picker', value ? [value] : []);
        });
        shortcutGroup.add(shortcutRow);
    }
}
