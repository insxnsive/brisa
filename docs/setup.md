# Setup

## Requirements

- Windows x64. The interface is designed for Windows 11.
- [WireSock Secure Connect SDK](https://wiresock.net/wiresock-sdk), including its `wiresock-client.exe` command-line client. If missing, Brisa fetches pinned version 3.4.8.1 directly from WireSock on first connection, verifies the installer SHA-256, then opens the vendor's installer and Windows elevation prompts. Newer versions may work, but compatibility has not been tested.
- [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/en-us/microsoft-edge/webview2/) for Proton's verification page.
- A Proton account or your own WireGuard `.conf` profile.

Download prerequisites from their publishers. The WireSock SDK Free tier is described by its vendor as non-commercial evaluation or internal proof-of-concept use, not production. Brisa does not bundle the SDK, is not affiliated with WireSock, and written clarification for production use has not been obtained. Its first-connection flow opens the pinned official installer so each user reviews and accepts the vendor's terms and Windows elevation prompt; that acceptance governs their own use.

You don't need the .NET SDK, Node or Go to use a release build.

## Installer

Download `Brisa-win-Setup.exe` from [Brisa Releases](https://github.com/insxnsive/brisa/releases) and run it. It installs for your Windows account and adds a Start menu shortcut. Open that shortcut with **Run as administrator** to manage WireSock. You can browse the interface without elevation, but connection changes are blocked when ownership cannot be inspected reliably. If you open Brisa without administrator rights, the main button reads Restart as administrator. Choose it and answer the Windows prompt, and Brisa reopens with full rights. The button stays unavailable while a tunnel is running, so a restart never loses track of it.

Brisa is not Authenticode-signed. Windows may show an unknown-publisher warning. Check that the download came from this repository; release checksums are in `SHA256SUMS`.

## Portable version

Extract the entire `Brisa-win-Portable.zip` into a folder you can write to. Keep the accompanying files in place and open `Brisa.exe` as administrator. Don't run it from inside the ZIP. The portable package also supports updates.

## First connection

1. If another GoLiveBypass or WireSock instance is connected, disconnect it using that app and quit it first. Brisa will not take over another app's tunnel.
2. When no Proton account is signed in, Brisa opens the Account screen automatically. Enter your credentials in the app and complete any verification there. Create a Free Account opens Proton’s official registration page in your browser. Brisa does not import accounts from the old app.
3. Alternatively, open Settings → Advanced and import your WireGuard profile. On the Account screen, Use a WireGuard .conf file instead takes you to the same place.
4. Choose Connect. On first use, if WireSock isn't installed, Brisa downloads the verified SDK installer from WireSock and opens it for you; complete its license and Windows elevation prompts. Brisa then continues the connection. Route selection stays under Route; normal browsing and other apps keep their existing connection. The country you pick there is remembered, and the route check at launch reuses it until you choose Automatic again.

The main interface is native WPF. WebView2 is used only for Proton verification, not for the application UI.

## Window and tray

The window's X button normally hides Brisa in the tray without disconnecting or restarting Discord. Double-click its tray icon or choose Open to return. Starting Brisa again while it is hidden brings the same window forward, even when the first copy runs as administrator. The tray menu shows the live status, for example Brisa: Connected (SV#43), and offers Open, the main action (Connect, Disconnect or Restart as administrator) and Exit. The main action is unavailable while a page is open or Brisa is busy. Choose Exit from the tray menu when you want to disconnect and quit. If the native service failed before the first status loaded and no native connection may be active, **Exit Brisa** and X close the failed window instead. That fallback never applies an update without a verified shutdown.

## Starting with Windows

Start with Windows adds Brisa to your account's sign-in list, and it opens on Home. Connecting needs administrator rights, so if you also turn on Connect when Brisa opens, Brisa registers a logon task for your account instead. The task is named `\Brisa\Startup-<id>` and starts Brisa at the highest available level, and the sign-in list entry is removed. Windows asks for administrator permission once when you switch between these modes.

Turn Start with Windows off before you uninstall Brisa. The uninstaller tries to remove the sign-in entry and the task, but Windows may refuse to delete a task that was created with administrator rights. A leftover task only fails quietly at sign in. To remove it, open an elevated terminal and run `schtasks /Delete /TN \Brisa\Startup-<id> /F`, using the exact name shown in Task Scheduler under the Brisa folder.

## Updates and saved data

Brisa checks at startup and periodically while open. It downloads newer published versions and waits until the application can close safely before applying them. Closing to the tray isn't an exit. You can also check in Settings → About and Updates. A normal Exit installs the staged update without reopening the app. Restart to Update closes safely and opens the updated version.

The update feed also carries earlier preview builds, so a future preview cannot replace a stable install by itself. Updates never come from the original GoLiveBypass repository.

Preferences remain in `%LOCALAPPDATA%\Brisa\settings.json`; native account state and profiles use the private `%LOCALAPPDATA%\Brisa\native-data` child directory. The parent is also the installer base, so Brisa does not treat installed application files as account data or recursively rewrite their permissions. Updating replaces the program, not those settings. Do not include either data location in bug reports. Proton sessions use Windows current-user DPAPI protection; runtime WireGuard profiles remain plaintext and require private NTFS permissions.

On first use after upgrading an older preview, Brisa migrates only its recognized account, state and profile files. Conflicting destinations and active or unknown WireSock state defer migration rather than overwrite data or interrupt a tunnel. Finish the existing connection normally before retrying; do not delete account/profile files to bypass this protection. Existing unsafe private-store ACLs, owners and reparse points are rejected. Sign-out retains explicitly imported custom profiles. See [privacy and local data](privacy.md).

## If something fails

- **Another tunnel is active:** disconnect it in its owning app. Don't kill unfamiliar WireSock processes.
- **Ownership cannot be verified:** open Brisa as administrator. It refuses to guess which tunnel belongs to it.
- **Verification won't open:** check that the WebView2 Runtime is installed. Brisa now offers to open the WebView2 download page, and the Setup.exe and Portable zip installs do not include the runtime.
- **Update check failed:** keep using the installed version and try again later. A failed download should not replace a working installation.

For reports, include your Brisa version, Windows version and the visible error. Never share credentials, verification codes, session files or the contents of a `.conf` profile.
