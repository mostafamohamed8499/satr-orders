/* Satr's Supabase project (the one called footed-prod in the dashboard). The project URL and the
 * publishable (anon) key are public by design: they only let a client talk to the API, and the
 * database's RLS limits a signed-in user to their own shop. They are the app's defaults, so the
 * login screen only asks for email and password.
 * The service-role / secret key is NEVER put here, in the app or in the repo; the only place it is
 * used is create-satr-user.command, which fetches it at run time and keeps it in memory. */
'use strict';

module.exports = Object.freeze({
  ref: 'jxuvjkqhlcxdzcjaufmy',
  url: 'https://jxuvjkqhlcxdzcjaufmy.supabase.co',
  anonKey: 'sb_publishable_3pb0dWKotg5tV9OkgG-qbA_aUoyTneK',
});
