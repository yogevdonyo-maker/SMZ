/* SMZ trade platform · connection settings.
   Leave both empty to run locally (one trader, data in this browser only). Paste the Supabase project URL and the
   anon public key to run the shared platform (sign-in by email code, leagues, leaderboards). */
window.SMZ_TRADE = {
  supabaseUrl: 'https://ehvaboaqcraexxeoletz.supabase.co',
  anonKey: 'sb_publishable_OYt3YjNw7nUkAm_UYB4ULw_G8F8xHhJ',
  serverSettle: false,   // true once the nightly settlement workflow (smz-settle.yml) is configured with the service key
};
