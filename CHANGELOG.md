# Changes

## 1.0.7

- Connect now finds Discord Phoenix when it is installed in the Stable folder, where Discord puts it for Nitro users. Brisa used to miss the open client and pick the old one.
- If Discord is closed, Connect opens the version you use: Phoenix if you switched to it, or the regular client if you didn't or switched back.
- Brisa keeps track of Phoenix when it updates while you are connected.
- If you switch between Phoenix and the regular client while connected, Brisa stops showing you as connected. Disconnect then reopens the client you switched to.
- Standalone Phoenix is found again now that its program is called `Discord.exe`. It still reopens with Sunbird if it was running with Sunbird before Connect.

## 1.0.6

- Brisa now supports Discord Phoenix (`DiscordDevelopment.exe`).
- Connect restarts the Discord clients you already have open. If Discord is closed, Connect opens Stable.
- Phoenix reopens with Sunbird if it was running with Sunbird before Connect.
- The tunnel now includes Phoenix's voice helper, `discord_media.exe`.
- Brisa gives a more specific error when it cannot verify Sunbird's setup or find Stable for a fresh launch.

## 1.0.5

- When Proton rejects the built-in client version with code 5001, 5003, or 5005, Brisa fetches the current Linux client version from upstream, retries the request, and caches the new version only after Proton accepts it. If a cached version is later rejected, Brisa deletes the cache and falls back to the built-in version. Release builds also stamp the current upstream client version into the helper when packaged.
- Proton verification challenges during sign-in setup, expired sessions, and VPN API errors now report their real error codes instead of showing the generic failure dialog.
- Legacy profile migration now runs through the packaged Brisa storage command using typed Windows service and process checks, so Windows accounts with non-ASCII temp paths no longer fail startup and WireSock profiles only migrate when no WireSock tunnel is active.

## 1.0.4

- A backend crash or a timed-out tunnel check no longer disables Home or traps Exit. Brisa asks once, says a tunnel may still be active, and keeps the update apply off.
- Closing while an account operation is running waits for that cancel before the tunnel check. A declined close leaves the open page usable.
- Restart as administrator keeps the window and mutex until an elevated child of the same account is ready. Entra ID accounts work, and a staged update offers Restart to Update instead.
- Tray Connect brings Home forward when Discord is open, so the restart confirmation is visible instead of changing a hidden button.
- A blank sign-in form and a rejected two-factor code keep their own inline guidance. A rejected verification address says so, and the verification and exit messages follow the selected language.
- WireSock logs live outside the private data folder and are cleared after the child exits, so a crash no longer blocks the next startup.
- An expired Proton session is cleared. A failed plan lookup keeps the last confirmed plan, falls back to Free per country, and reports country failures with their own code.
- Discord auto-updates while connected keep the running status, and Disconnect reopens the updated client.
- Tunnel stop, retry and rollback bypass the background inspection cooldown, so a single failed read no longer strands an active tunnel.

## 1.0.4-beta.1

- Proton sign-in works again after Proton stopped accepting the older helper version (code 5003). The helper now sends the current Linux client identifier, and if Proton raises its minimum version again, Brisa says to update or import a .conf file without deleting your saved session.
- Home has a bell in the top-left corner. It combines ready updates with notices signed by the project, and the unread count clears once you open it.
- Brisa can run its main action from the tray, and the menu shows the current status, opens the window, and adapts to whether you are signed in. The icon comes back after Explorer restarts.
- Connect asks for a second click when Discord is already open, so you do not restart an active session by accident.
- On a Limited account the main button offers Restart as administrator instead of failing, an unelevated launch wakes the elevated window, and a relaunch keeps the install and clients you picked.
- With Connect when Brisa opens turned on alongside Start with Windows, a per-user sign-in task starts Brisa at logon without waiting for a UAC prompt.
- Choosing a route opens inside the main window with live ping previews for each country, and remembers the country you picked for the launch check and auto-connect. Automatic selection now weights latency ahead of server load and measures pings directly without extra helper processes.
- Account sign-in links straight to .conf import, and the WireSock SDK banner stays hidden until an install attempt fails in that session.
- Settings keeps unsaved edits when you open Advanced, and going back returns straight to Settings instead of flashing Home. Links in the light theme are dark enough to read, and returning Home unlocks Connect right away.
- Connect verification retries inside a short settle window, so a Discord updater restart no longer raises a false unverified route dialog.

## 1.0.3

- Brisa checks the route once when it opens, when you are signed in and nothing is connected, and moves to a better server if it finds one. The route used to be chosen the first time a profile was generated and reused by every later connect, so one stale pick could sit there for weeks.
- The quiet check never blocks a button. Connect, Disconnect, Optimize, Import and Exit cancel it first and wait for the backend to go idle, a cancel that lands while the backend is still inspecting now ends the check instead of letting it run, and any failure keeps the route you already had.
- Startup is lighter. The portable build ships ahead-of-time compiled, the tray icon and updater are created after the window is painted, and the first update check waits 25 seconds instead of competing with the first frame.
- The storage check at startup runs inside Brisa instead of starting a second helper, and the duplicate ACL read that followed it is gone.
- Status reads less of the machine. A refresh that lands while the window is minimized is skipped, a snapshot reuses the username and Proton plan it already has instead of generating them again, and a stable flow reading is reused rather than re-read.
- Looking for stopped or absent WireSock services no longer goes through WMI, so a machine without it finishes the inspection in one pass instead of waiting out a query that cannot answer.
- A hashed lease confirmation is reused and the SDK pair is revalidated directly, which drops a redundant round trip from each elevated step.
- Discord detection reads the running process by name and keeps one PowerShell helper per loop instead of starting one per check.
- A relaunch stays in the installation you picked, keeps the clients you selected, and survives a version change of the Discord client without falling back to a different install.
- A connect failure that arrives without a specific code now reports a translated reason instead of a bare error.

## 1.0.2

- Startup works on PCs where the Windows account name has an accented character. Those machines showed "the native service stopped" before the first status and could not generate a log at all.
- The same characters no longer break tunnel ownership or Discord detection after startup. Brisa used to read its own tunnel as someone else's and refuse to connect, or report Discord stopped while it was still running.
- A startup failure reports a code, and the support log still works when the native service is already gone. Unknown failures keep their code instead of vanishing.
- A WireSock query that cannot run no longer counts as "no tunnel". With WMI unavailable, Brisa reports the state as unknown and refuses to guess who owns the tunnel.
- Status no longer starts the Proton helper on every refresh, and a failed WireSock query is not repeated each time.
- The status card waits 30 seconds before reporting a timeout, and a first load that times out says so instead of showing a generic failure.
- The log error message follows the interface language.

## 1.0.1

- Home now says when WireSock SDK is missing: one red line above the primary action, shown only when the probe could prove the absence, with a link to the vendor's SDK page. The setup failure dialog carries the same link instead of leaving the user with a restart instruction.
- English is the default interface language everywhere except a Windows set to Portuguese (Brazil) or Portuguese (Portugal). Other Portuguese locales, such as Angola and Mozambique, now open in English, and the language setting still switches by hand.
- The Brazilian Portuguese README is the repository's main page. The English page moved to `README.en.md`, and both installers ship with both pages.
- No change to the installation flow, the pinned SDK download or the tunnel.

## 1.0.0

First stable release. The beta line ends here; the Windows interface, the connection path and the update flow are the ones that shipped through 0.1.0-beta.10.

- One card on Home: status, route and traffic in a single surface, with the primary action below it and the traffic panel keeping a fixed height so the layout does not jump between states.
- Two colours do the work. Coral marks an action, teal marks a connected or protected state, and every other state is neutral grey in both themes.
- Settings is one General page: theme, start with Windows, connection details and language, with the tray note. No scrollbar at the default window size.
- Advanced explains what the support log contains before generating it, and a rejected configuration says why in plain language.
- Every visible string exists in English and Brazilian Portuguese. Language sits in Settings, System follows Windows, and a change repaints the open window without a restart.
- Backend failures arrive as codes the interface translates, so a Portuguese user reads a Portuguese reason instead of the backend's English sentence.
- The generated support log now states whether the packaged Proton helper is present, which is the first thing support needs when a sign-in fails.
- Route row shows server and ping, trims the long country name first, and says through a tooltip why the route is locked while connected.
- Numbers and dates follow the chosen language; durations and log timestamps stay invariant so a log reads the same on any machine.
- Accessible names on the route, the traffic chart and the direction glyphs, visible focus rings, and WCAG AA contrast in both themes.
- Motion is limited to a change of state, over 150 to 200 ms, and honours the Windows animation setting.

Brisa is not Authenticode-signed. Checksums in `SHA256SUMS` prove integrity, not publisher identity. WireSock's SDK Free tier carries the vendor's own terms; Brisa does not bundle the SDK.

## 0.1.0-beta.10

- Rebuild Home around one surface: status, route and traffic sit in a single card, with the primary action below it and the traffic card keeping a fixed height so the layout does not jump between states.
- Apply one colour rule. Coral marks an action, teal marks a connected or protected state, and every other state is neutral grey. The same rule covers both themes.
- Rebuild Settings as a General section with theme, start with Windows, connection details and language, plus the tray note. The page no longer scrolls at the default window size.
- Rework Advanced so the support log explains what it contains before you generate it, and an imported configuration that Brisa rejects says why in plain language.
- Put the server and its ping on the country's line, with the long country name trimming first so the server and the ping stay whole, and explain through a tooltip why the route is locked while connected.
- Translate the whole interface into Brazilian Portuguese. Language sits in Settings with System, English and Portuguese (Brazil); System follows Windows, and a change repaints the open window without closing it.
- Turn every backend failure into a code the interface translates, so a Portuguese user reads a Portuguese reason and never the backend's English sentence.
- Format numbers and dates with the chosen language. Durations and log timestamps stay invariant, so a log reads the same on any machine.
- Leave product names, the GPL text, the vendor installer and the generated log in English by design, and take country names from one bundled CLDR table instead of translating them one by one.
- Name the route, the traffic chart and the direction glyphs for screen readers, keep focus rings visible in both themes, and meet WCAG AA contrast throughout.
- Animate only a change of state, over 150 to 200 ms, and honour the Windows animation setting.

## 0.1.0-beta.9

- Refuse to run a WireSock binary that is not signed by the vendor or that sits in a folder a normal user can write to. Discovery reads the machine-wide install only, checks the executable and its booster, compares the certificate subject exactly, and re-checks both immediately before every elevated use.
- Keep a stop that already confirmed the tunnel is down from failing: an optional global action that cannot be verified is skipped instead of turning the result into "still running", and the network-lock reset, DNS reset and cache flush each stay inside their own budget.
- Pause the three-minute connect deadline while the vendor installer is open, with a thirty-minute ceiling and an explicit timeout message instead of a silent cancellation.
- Stop trapping the user in a window that cannot close. When the installer state is unknown the exit path asks "Exit Brisa anyway?" and says Discord was closed; the backend refuses cancellation while supervision is lost instead of reporting a normal cancel.
- Bound every backend call. The stop reserves ten seconds for its final check, the residual read always carries a real timeout, and the exit path no longer runs the snapshot, the disconnect and the confirming snapshot on one shared token.
- Report a snapshot that overlapped a connect or a disconnect as stale instead of publishing a pre-tunnel reading, and re-check freshness at every use rather than once after the inspection.
- Probe WireSock once per selection, asynchronously, with the trust verdict included. Connection setup went from about 3 s to about 1.4 s on the development machine.
- Close Discord before stopping the tunnel and put it back on the normal route afterwards. If Discord cannot be found, stop the tunnel anyway and record the failure rather than leaving the tunnel running.
- Sweep stale cancellation markers left by earlier attempts, and share one inspection between concurrent snapshots so a slow query does not open a second one.
- Remove the dead tunnel and route orchestration code left behind by the earlier installer work.

## 0.1.0-beta.8

- Fix the packaged backend exiting before status and sign-in become available. Windows PowerShell now compiles the private-storage helper against its own .NET Framework assemblies, not Brisa's bundled .NET assemblies in the application working directory.
- Gate packaging on real production-backend startup from the packaged app directory, with disposable account-free storage. Check fresh startup, restart, status, helper availability and account-request validation without signing in or changing tunnels. The existing UI fixtures alone did not cover this path.
- Preserve the private-storage permission checks, migration safeguards and tunnel-ownership protections.

## 0.1.0-beta.7

- Fix the failed-startup exit loop. A terminal, idle backend failure now offers **Exit Brisa**, and the window close button exits instead of hiding a broken window. Normal working connections still close to the tray.
- Keep possible native-tunnel ownership after an interrupted Connect; an unavailable service cannot authorize an unverified disconnect or update application.
- Separate private native account/configuration storage from the installer directory. Migrate only recognized legacy files, preserve conflicts, and defer migration while WireSock activity is active or unknown.
- Fail current and later requests promptly when the backend transport ends; join concurrent shutdown calls and both output readers. Bound initial status loading and prevent late startup from restarting closed-window polling.
- Save settings atomically, retain the previous state on failure, and restore the previous startup choice if file replacement fails.
- Serialize updater startup/check/disposal, preserve an already-staged update when a newer download fails, suppress late notifications after disposal, and isolate failing UI subscribers.

## 0.1.0-beta.6

- Fix Windows PowerShell module discovery when a PowerShell 7 parent launches Brisa or the installer fixtures; preserve the fail-closed ACL checks and real checksum validation.
- Add short same-window page transitions that honor Windows animation preferences and stop cleanly on Back or close.
- Constrain expanded About and Updates content to the Settings viewport; add loaded-window wrapping and hit-target checks in both themes.
- Reject managed data trees with unsafe Windows ACLs or ownership before the backend uses them; retain DPAPI session encryption and document plaintext runtime-profile limits.
- Replace arbitrary helper failure text with fixed, actionable messages. Omit untrusted diagnostic strings while retaining safe status fields.
- Pin both README installation blocks to an immutable script commit and verify its SHA-256 before execution. Harden release metadata checks, cancellation/retry and reboot guidance; include installation scripts in matching-source archives.

These changes first shipped in beta.6. The beta.5 candidate below was never published.

## 0.1.0-beta.5 (unpublished candidate)

- Add short same-window page transitions that honor Windows animation preferences and stop cleanly on Back or close.
- Constrain expanded About and Updates content to the Settings viewport; add loaded-window wrapping and hit-target checks in both themes.
- Reject managed data trees with unsafe Windows ACLs or ownership before the backend uses them; retain DPAPI session encryption and document plaintext runtime-profile limits.
- Replace arbitrary helper failure text with fixed, actionable messages. Omit untrusted diagnostic strings while retaining safe status fields.
- Pin both README installation blocks to an immutable script commit and verify its SHA-256 before execution. Harden release metadata checks, cancellation/retry and reboot guidance; include installation scripts in matching-source archives.

## 0.1.0-beta.4 (published 2026-09-25)

- On first connection, detect and obtain the compatible x64 WireSock SDK directly from WireSock when missing. Verify the pinned installer hash and show the vendor's installer and Windows elevation prompts; Brisa does not bundle SDK files or install silently.

## 0.1.0-beta.3

- Fix Discord shutdown falsely failing on a child that is already exiting after its parent closes; validate and terminate against a held OS process handle without weakening path ownership checks.
- Keep Brisa and the connection running in the tray when the window is closed, including installations with the old close-to-tray option disabled. Only explicit Exit or an update restart performs shutdown.
- Open inline Proton sign-in for new accounts, make the signed-out primary action Sign In, and link directly to Proton’s free-account registration page.

- Close and confirm Discord before changing its route, then reopen and confirm it after the tunnel settles. Repeat the sequence when disconnecting.
- Resolve the real versioned Discord client instead of its short-lived root launcher, and restart running clients rather than opening every installed flavor.
- Batch exact-path-checked process termination so multi-process clients do not exhaust the shutdown window. Restore Discord on the normal route after failed or cancelled activation.
- Restore directory and scoped updater routing alongside the Discord executable.
- Separate tunnel ownership from verified routing. Failed probes and orphan tunnels no longer appear as Connected; Disconnect remains available.
- Show animated connecting/disconnecting progress and operation stages without adding another page.
- Refresh connection health, report launch failures, join cancellation cleanup, and preserve the restored Discord process when Brisa exits.

## 0.1.0-beta.2

First Brisa preview, forked from GoLiveBypass 2.0.9.

- Native Windows interface with light/dark themes and Account/Settings navigation in one window.
- Repaired Proton verification and cancellation handling, with ownership checks before changing a tunnel.
- Windows-only project layout, without the Electron app or plugin distributions.
- Installer and background release updates that wait for a safe restart.

These remain unsigned previews. The maintainer has accepted the current live connection/routing path; clean-machine prerequisite/account verification, reboot, installed upgrade and uninstall remain open. See [the verification scope](docs/verification.md).
