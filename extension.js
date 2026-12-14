// SPDX-License-Identifier: GPL-2.0-or-later

// A small loader that stays the same from one version to the next. GNOME Shell imports an
// extension's extension.js once per session and can't load a newer copy of it, so a reinstall
// would otherwise need a new login. The indicator itself lives in builds/<id>/indicator.js, a new
// folder for each install (install.sh), and each enable() imports the build named in
// builds/current: a path the Shell hasn't imported yet, so it gets the new code. A reinstall then
// needs only a disable and an enable, which install.sh does. (Same pattern as gatus-indicator.)

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

export default class F5VpnIndicatorExtension extends Extension {
    async enable() {
        const builds = this.dir.get_child('builds');
        const [, bytes] = builds.get_child('current').load_contents(null);
        const build = new TextDecoder().decode(bytes).trim();
        // A disable() that arrives while the import is still running wins.
        const token = this._token = Symbol('enable');
        const module = await import(builds.get_child(build).get_child('indicator.js').get_uri());
        if (this._token !== token)
            return;
        this._indicator = module.create(this);
    }

    disable() {
        this._token = null;
        this._indicator?.destroy();
        this._indicator = null;
    }
}
