/*
 * Opening at login. On a Mac it is on by default: turned on once, the first time the installed app
 * runs with it off. After that the choice is the user's (the checkbox in Settings).
 *
 * macOS 13+ accepts a login item only from a signed app, and Satr is not signed ("Operation not
 * permitted"). So on a Mac a LaunchAgent file does it instead: macOS reads it at the next login and
 * opens the app quietly (--hidden). Turning it off removes that one file.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const LABEL = 'store.satrhijab.orders.login';
const ARGS = ['--hidden'];
const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const agentFile = (home) => path.join(home, 'Library/LaunchAgents', `${LABEL}.plist`);

/** /Applications/X.app/Contents/MacOS/X → /Applications/X.app */
const bundleOf = (exe) => path.resolve(exe, '../../..');

function agentPlist(bundle) {
  const args = ['/usr/bin/open', '-g', '-a', bundle, '--args', ...ARGS];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${xml(a)}</string>`).join('\n')}
  </array>
  <key>RunAtLoad</key><true/>
  <key>LimitLoadToSessionType</key><string>Aqua</string>
</dict>
</plist>
`;
}

/** app: Electron's app. home/exe: overridable for the tests. */
function loginItem({ app, platform = process.platform, home = app.getPath('home'), exe = app.getPath('exe') }) {
  const isMac = platform === 'darwin';
  const file = agentFile(home);
  const query = platform === 'win32' ? { args: ARGS } : {};
  return {
    isMac,
    get() {
      return isMac ? fs.existsSync(file) : !!app.getLoginItemSettings(query).openAtLogin;
    },
    set(on) {
      if (!isMac) app.setLoginItemSettings({ openAtLogin: !!on, ...query });
      else if (on) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, agentPlist(bundleOf(exe)));
      } else if (fs.existsSync(file)) fs.unlinkSync(file);
      return this.get();
    },
  };
}

/** Returns true when this run turned it on. */
function ensureLoginDefault({ app, settings, item }) {
  if (!item.isMac || !app.isPackaged || settings.load().loginItemAsked) return false;
  const was = item.get();
  if (!was && !item.set(true)) return false; // tried again on the next launch
  settings.saveInternal({ loginItemAsked: true });
  return !was;
}

module.exports = { loginItem, ensureLoginDefault, agentFile, agentPlist, bundleOf, LABEL };
