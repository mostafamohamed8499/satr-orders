/*
 * Opening at login is on by default on a Mac: turned on once, the first time the installed app runs
 * with it off. After that the choice is the user's (the checkbox in Settings, or System Settings).
 */
'use strict';

/** Returns true when this run turned it on. */
function ensureLoginDefault({ app, settings, isMac }) {
  if (!isMac || !app.isPackaged || settings.load().loginItemAsked) return false;
  const on = () => !!app.getLoginItemSettings().openAtLogin;
  const was = on();
  if (!was) app.setLoginItemSettings({ openAtLogin: true });
  // macOS may refuse or wait for an approval: then it's tried again on the next launch.
  if (!on()) return false;
  settings.saveInternal({ loginItemAsked: true });
  return !was;
}

module.exports = { ensureLoginDefault };
