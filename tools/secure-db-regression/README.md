# secure-db regression kit

`secure-db` is the only door to customer data (every punch, report and login goes through it), so
nothing is deployed without both of these.

1. **diff-test.mjs** (before deploying). Loads the deployed code and the edited file side by side,
   against an emulated database, sends both the same 60+ requests (kiosk punches and reads, admin
   reads and writes, paged reports, actions, refusals) and compares every response and every
   database call. A change is only acceptable if the differences are the ones you intended.
2. **live-smoke.mjs** (before and after deploying). Read-only calls and writes that must be refused,
   against the real function and up to four live sites. Nothing is created. Diff the two outputs.
   The kiosk site ids are credentials and are not kept in this public repo: pass them in the
   `SMOKE_SITE_IDS` environment variable (comma-separated, up to four; the owner keeps the list in
   the private claude-ops repo under `docs-private/`). Without it the script uses synthetic ids and
   still runs, but the per-site lines are then not a meaningful comparison.
3. **anon-exposure-check.mjs** (after every migration, and before a release that adds a table or a function).
   Asserts that the public anon key reaches no table (every anon GET is refused), cannot list the avatars
   and logos buckets, and that the set of functions anon may execute equals
   `anon-function-allowlist.txt` (exactly the `rpc('...')` calls in index.html and employee.html). With
   `SUPABASE_SERVICE_ROLE_KEY` set it also reads `public.security_audit_snapshot()` and fails if any public table
   carries an anon/authenticated/PUBLIC privilege, lacks row level security, if `authenticated` can execute a
   function, if default privileges would hand future objects to anon, if storage.objects has a SELECT policy, or
   if the `http` extension is installed. Prints names and counts only. A new browser-callable function means
   a deliberate `grant execute ... to anon` plus a line in the allowlist.

4. **function-gate-test.mjs** (offline, whenever a mail or cron function changes). Loads churn-survey, send-period-summary,
   notify-missed-punch and notify-time-off with a stubbed database and mail provider and asserts that the public key, no
   credential and a wrong bearer get 401, that the service key and the cron secret get `{ok:true}` from `auth_probe`, and
   that nothing reaches the mail provider. Browsers never call these functions: they call secure-db actions
   (`notify_request`, `send_period_summary`, `survey_notify`), covered by diff-test groups `notify`, `period`, `survey`,
   and by `tools/notify-secure-db-test.mjs` for the pages. Role rules (manager / co-admin / owner) are the `roles`,
   `joinreq`, `admins-out` and `preauth` groups. The live probe must never send `auth_probe` to a function that is not
   gated yet: for churn-survey and send-period-summary that body runs the whole job.

5. **Private images** (employee photos and company logos, buckets `avatars` and `logos` are private since 2026-11-01).
   diff-test groups `images` (signed urls out, one batched Storage call, per-isolate cache, the `kiosk_bootstrap` action,
   writes mapped back to the stored address and refused unless the object belongs to the caller's own company folder)
   and `images-email` (30 day signed logo in the employee invitation mail). Pages: `tools/private-images-test.mjs`.
   `anon-exposure-check.mjs` also fails if a bare public address of either bucket opens. Rollback of the buckets:
   `update storage.buckets set public = true where id in ('avatars','logos');`
6. **Spreadsheet formula injection** is covered by `tools/export-formula-test.mjs` (index.html exports, real SheetJS) and
   by the CSV attachment of send-period-summary (`csvText`).
7. **AI connector (Claude / ChatGPT)**: the `mcp` function (sign-in service + MCP server) and the secure-db actions
   `mcp_consent_info`, `mcp_consent`, `mcp_list_grants`, `mcp_revoke_grant`, `set_ai_apps`.
   - `tools/mcp-connector-test.mjs` (before deploying either function): loads BOTH functions against an in-memory
     database that enforces the real table rules, and plays the attacks: foreign and look-alike callbacks, altered or
     forged sign-in requests, missing / empty / wrong PKCE verifier, reused and expired codes, a replayed refresh
     token, another tenant's connections, a manager or co-admin flipping the owner's switch, the super admin, a
     suspended or expired account, an account whose subscription ended or dropped below Growth (no tool answers from
     the next call on), oversized and endless uploads, and a scan proving no code or token is ever stored or logged
     in the clear.
     With `MCP_URL=<deployed address>` it sends only requests that must be refused (nothing is created).
   - diff-test group `mcp`: the new actions turn away callers without a session and the connector tables stay
     unreachable through the table path. Run with `mcp` as the group allowed to differ.
   - `tools/ai-apps-test.mjs`: the consent page (`connect.html`) and the "AI apps" card, network stubbed.
   - The mcp_* tables are deliberately NOT in `APP_TABLES`. The trigger function added by
     `20261112_mcp_revoke_trigger.sql` is not callable by anon, so the allowlist stays as it is.
8. **Calendar links** ("Add my shifts to my calendar"): the `calendar-feed` function and the secure-db actions
   `calendar_feed_status` and `calendar_feed_cancel`.
   - `tools/calendar-feed-test.mjs` (before deploying the function): the calendar text (escaping of people's text,
     folding, time zones), addresses that are not a link never reaching the database, one answer for every link
     that does not work, 503 (never "not found") when the database is down, and no secret in logs or answers.
     With `FEED_URL=<deployed address>` it sends only requests that must be refused. `tools/calendar-feed-mutation-check.mjs`
     breaks each rule in a copy and expects the suite to notice.
   - The database side (a link returns only its own employee's shifts; plan, Scheduling, portal account and
     employee checked on every read; 60 reads an hour; 5 new links an hour) is proven by a rolled-back run on the
     database, described in the header of `supabase/migrations/20261113_calendar_feeds.sql`.
   - diff-test group `calfeed`: no session, another account, the super admin, a manager outside their sites, ids
     carrying filter text, and the table path. Run with `calfeed` as the group allowed to differ.
   - `tools/calendar-card-test.mjs`: the portal card, network stubbed.
   - `calendar_feeds` is deliberately NOT in `APP_TABLES`. The three `portal_calendar_feed_*` functions are in
     `anon-function-allowlist.txt` (the portal calls them); `calendar_feed_read` is service-only.
9. **Admin sign-in door** (Google and Apple sign-in, authenticator codes, passkeys, recovery codes, "require two-step
   sign-in"): the `admin-auth` function.
   - `tools/admin-auth-test.mjs` (before deploying the function): loads the function against an in-memory database
     that replays the SQL functions of `supabase/migrations/20261129_admin_identities_two_step.sql` and enforces the
     table rules. Google and Apple are played by two throw-away signing keys, the authenticator app and the passkey
     device by Node's own crypto. It plays the attacks: forged, unsigned, expired, replayed and wrong-audience proofs;
     linking by an address the provider does not vouch for; a password-only set-up ticket trying to add a second step
     without the mailbox code; wrong codes past the limits; a passkey answer for another site, challenge or account;
     one account acting on another; a stolen session without a fresh proof; missing, NULL and junk fields on every
     action; the database, the key service or the mail provider not answering. It also proves that the function never
     issues a session itself and that no ticket, code, secret or proof is stored, logged or put in a database address.
   - `tools/admin-auth-mutation-check.mjs` breaks each rule in a copy and expects the suite to notice.
   - `tools/provider-signin-test.mjs` (part of `node check.mjs`): the website's side. The page is served from disk at
     the site's own address and Google, Apple, the function and secure-db are played by the test. It checks what the
     page sends (the proof, the raw random value whose SHA-256 the provider signed, never an account id), that no
     answer but a session from the server signs anyone in, that the session goes nowhere but our own server, that
     server text is never shown as markup, and that the buttons do not exist on a clock-in tablet, in the demo or at
     another address.
   - `tools/two-step-test.mjs` (part of `node check.mjs`): the website's side of the second step, in French and
     English: the window at sign-in (code, recovery code, passkey, a required set-up with the mailbox code, the QR
     code decoded back), My Profile (set up, add or remove a method, new recovery codes, locked on Free), the owner's
     card (switch, who has it, reset), Connected accounts, and connect.html. It checks that a ticket, a recovery code
     or an authenticator key is never kept in storage or the address and is wiped when the window closes, that only a
     session from the server signs anyone in (never after the window was closed), that `mint_admin_session` answers
     once for a wrong password and `verify_admin_login` is never asked about a two-step account, and that server text
     is never shown as markup.
   - The owner's switch and a reset also disconnect AI apps (Claude, ChatGPT) of the admins concerned (`mcp_grants`
     revoked with reason `owner`, tokens and pending codes deleted); `admin-auth-test.mjs` and its mutation check cover it.
   - The database side (ticket limits, single use, the mailbox gate, who is an owner) was proven by a rolled-back run
     on the database, described in the header of that migration. The eight tables are deliberately NOT in
     `APP_TABLES` and none of the eight functions is callable by anon, so the allowlist stays as it is.
10. **Admin Apple Watch** (2026-11-28): migration `20261201_admin_watch.sql`, secure-db actions `watch_whos_in`, `watch_requests`,
   `watch_decide`, `watch_signout` (watch token) and `watch_issue`, `watch_status`, `watch_signout`, `follows_get`,
   `follows_set` (phone session), send-push mode `punch_event`.
   - diff-test group `watch`: a watch token on every table route, on every non-watch action, together with a session token,
     a kiosk id or a PIN proof (all 403, nothing upstream); malformed, unknown, expired, Free, suspended and super-admin
     watch tokens (401); a manager outside their sites (not_found / 403); reviewed_by and admin_id in a body ignored; the
     missed-punch approval refused (`needs_phone`) when the sequence check is not clean; decision and hand-over limits; the
     two tables unreachable through the table path. Run with `watch` as the group allowed to differ.
   - `watch-punch-rules-test.mjs`: the copy of the admin app's punch rules inside secure-db (between the "punchRules port"
     BEGIN and END lines) runs the app's own test cases, and is compared with the app's file on 20 000 random situations
     when the app repo is on the machine (`ADMIN_APP_DIR`, default `~/punchclock-admin`). Also the company time-zone helper.
   - `send-push-punch-event-test.mjs`: who gets a punch notification (active, same account, a manager only for their site,
     Growth and up, 60 an hour), the text (plain, one line, EN/FR), the unchanged auth gate, no token in a log.
   - The database side (hashing, one watch per phone session, cascade on phone sign-out, 10 hand-overs an hour, 25 follows,
     who is in over 16 h, the atomic approval, the trigger queueing one call only with a follower, grants and RLS) was proven
     by a rolled-back run of the migration plus assertions on 2026-11-28 (nothing persisted). Repeat it before applying.
   - Review fixes (2026-11-29), also in group `watch`: 503 (never 401) when a lookup cannot be answered, `watch_signout_all`,
     follows pruned when out of scope, decisions pinned to the request's site. `send-push-punch-event-test.mjs` covers the
     trigger's own `punch_push_secret` (punch_event only), the cap claimed in the database first (`admin_punch_push_claim`)
     and future-dated punches. The rolled-back run was repeated on 2026-11-29 with the claim, the secret, the 6-hour
     trigger condition, the purge job and the approval's company checks.
   - `change_own_password` (section 6 of the migration, owner's OK 2026-11-29): a rolled-back run proved a wrong current
     password changes nothing, a success keeps the caller's session and ends the admin's other sessions and every watch,
     another admin is untouched, and the signature, answers and grants (postgres, service_role, anon) are unchanged.
   - `admin_watch_sessions` and `admin_punch_follows` are deliberately NOT in `APP_TABLES`; no new function is granted to anon.

Needs Node 22 or newer (runs the TypeScript directly).

**Clock-in tablets** (what they see and write): diff-test group `kiosk-narrow`, and `tools/kiosk-limits-test.mjs` (wrong PINs
and visitor check-ins, one by one and in a burst, against a database that remembers).
