using System.Text.Json;
using System.IO;
using Brisa.Models;
using Brisa.Security;
using Brisa.Services;

var tests = new (string Name, Action Run)[]
{
    ("the in-process storage check prepares a private store and refuses what it must", () =>
    {
        var root = Path.Combine(Path.GetTempPath(), "brisa-host-store-" + Guid.NewGuid().ToString("N"));
        var store = Path.Combine(root, "Brisa");
        Directory.CreateDirectory(store);
        try
        {
            Assert(BackendClient.VerifyStorage(store) == Path.GetFullPath(store));
            var data = new DirectoryInfo(Path.Combine(store, "native-data"));
            Assert(data.Exists && data.GetAccessControl().AreAccessRulesProtected);
            // A legacy file needs a WireSock inspection only the backend can do: the host refuses.
            File.WriteAllText(Path.Combine(store, "state.json"), "legacy");
            Assert(BackendClient.VerifyStorage(store) is null);
            Assert(File.ReadAllText(Path.Combine(store, "state.json")) == "legacy");
            File.Delete(Path.Combine(store, "state.json"));
            // A junction in place of native-data is a reparse point: refused.
            data.Delete(true);
            var outside = Directory.CreateDirectory(Path.Combine(root, "outside")).FullName;
            using (var mklink = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd.exe", $"/c mklink /J \"{data.FullName}\" \"{outside}\"") { CreateNoWindow = true, UseShellExecute = false }))
                mklink!.WaitForExit();
            Assert(Directory.Exists(data.FullName) && new DirectoryInfo(data.FullName).LinkTarget is not null);
            Assert(BackendClient.VerifyStorage(store) is null);
            Directory.Delete(data.FullName);
        }
        finally { Directory.Delete(root, true); }
    }),
    ("the packaged storage command migrates Unicode paths and maps conflicts", () =>
    {
        var exe = Path.Combine(AppContext.BaseDirectory, "Brisa.exe");
        Assert(File.Exists(exe));
        Assert(RunStorage("relative", "-") == 1);
        Assert(RunStorage("C:\\fixture\\Brisa", "bad") == 1);
        var root = Path.Combine(Path.GetTempPath(), "brisa-storage-cli-" + Guid.NewGuid().ToString("N") + "-\u00e7\u00e3o-\u6e2c\u8a66");
        var store = Path.Combine(root, "Brisa");
        Directory.CreateDirectory(store);
        try
        {
            var legacy = new byte[] { 0, 255, 17, 10 };
            File.WriteAllBytes(Path.Combine(store, "state.json"), legacy);
            Assert(RunStorage(store, "-") == 0);
            Assert(File.ReadAllBytes(Path.Combine(store, "native-data", "state.json")).SequenceEqual(legacy));
            Assert(!File.Exists(Path.Combine(store, "state.json")));

            // The private destination already exists; a changed legacy source is a conflict.
            File.WriteAllText(Path.Combine(store, "state.json"), "different");
            Assert(RunStorage(store, "-") == 2);

            var shortRoot = Path.Combine(Path.GetTempPath(), "brisa-short-path-" + Guid.NewGuid().ToString("N"));
            var shortTarget = Path.Combine(shortRoot, "Brisa");
            Directory.CreateDirectory(shortTarget);
            try
            {
                using var shortProc = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo("cmd.exe", $"/c for %I in (\"{shortTarget}\") do @echo %~sI")
                {
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                });
                var shortPath = shortProc!.StandardOutput.ReadToEnd().Trim();
                shortProc.WaitForExit();
                Assert(shortPath.Contains('~') && !String.Equals(shortPath, shortTarget, StringComparison.OrdinalIgnoreCase));
                File.WriteAllBytes(Path.Combine(shortTarget, "state.json"), legacy);
                Assert(RunStorage(shortPath, "-") == 0);
                Assert(File.ReadAllBytes(Path.Combine(shortTarget, "native-data", "state.json")).SequenceEqual(legacy));
            }
            finally { Directory.Delete(shortRoot, true); }
            Assert(RunStorage("C:\\fixture\\..\\Brisa", "-") == 1);
            Assert(RunStorage("C:\\fixture\\Brisa\\", "-") == 1);
            Assert(RunStorage("C:/fixture/Brisa", "-") == 1);

            var configStore = Path.Combine(root, "Config");
            Directory.CreateDirectory(configStore);
            var config = Path.Combine(configStore, "native-wiresock.conf");
            File.WriteAllText(config, "inspected config");
            var hash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(config)));
            Assert(BrisaStorageTransaction.Run(configStore, true, 0, 0, () => true, hash) == Path.Combine(configStore, "native-data"));
            Assert(File.ReadAllText(Path.Combine(configStore, "native-data", "native-wiresock.conf")) == "inspected config");
            var changedStore = Path.Combine(root, "Changed");
            Directory.CreateDirectory(changedStore);
            var changed = Path.Combine(changedStore, "native-wiresock.conf");
            File.WriteAllText(changed, "before");
            var oldHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(changed)));
            File.WriteAllText(changed, "after");
            try
            {
                BrisaStorageTransaction.Run(changedStore, true, 0, 0, () => true, oldHash);
                Assert(false);
            }
            catch (IOException) { }
            Assert(File.ReadAllText(changed) == "after");

            var guarded = Path.Combine(root, "Guarded");
            Directory.CreateDirectory(guarded);
            var guardedConfig = Path.Combine(guarded, "native-wiresock.conf");
            File.WriteAllText(guardedConfig, "guarded");
            var guardedHash = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(guardedConfig)));
            try
            {
                BrisaStorageTransaction.Run(guarded, true, 0, 0, () => false, guardedHash);
                Assert(false);
            }
            catch (IOException) { }
            Assert(File.ReadAllText(guardedConfig) == "guarded");
        }
        finally { Directory.Delete(root, true); }

        int RunStorage(string target, string hash)
        {
            using var process = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(exe)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                ArgumentList = { "--storage-run", target, hash },
            });
            if (!process!.WaitForExit(30_000))
            {
                try { process.Kill(true); } catch { }
                Assert(false);
            }
            return process.ExitCode;
        }
    }),
    ("the storage idle decision accepts only absent or stopped services and absent clients", () =>
    {
        var absent = BrisaStorageCommand.ServiceState.Absent;
        var stopped = BrisaStorageCommand.ServiceState.Stopped;
        var absentClient = BrisaStorageCommand.ProcessState.Absent;
        Assert(BrisaStorageCommand.IsIdle(new[] { stopped, absent }, absentClient));
        Assert(BrisaStorageCommand.IsIdle(new[] { absent, absent }, absentClient));
        foreach (var state in new[]
        {
            BrisaStorageCommand.ServiceState.Running,
            BrisaStorageCommand.ServiceState.Pending,
            BrisaStorageCommand.ServiceState.Paused,
            BrisaStorageCommand.ServiceState.Unknown,
        })
        {
            Assert(!BrisaStorageCommand.IsIdle(new[] { state, absent }, absentClient));
            Assert(!BrisaStorageCommand.IsIdle(new[] { stopped, state }, absentClient));
        }
        Assert(!BrisaStorageCommand.IsIdle(new[] { stopped, absent }, BrisaStorageCommand.ProcessState.Present));
        Assert(!BrisaStorageCommand.IsIdle(new[] { stopped, absent }, BrisaStorageCommand.ProcessState.Unavailable));
        Assert(BrisaStorageCommand.IsClientImageName("wiresock-client"));
        Assert(BrisaStorageCommand.IsClientImageName("WIRESOCK-CLIENT"));
        Assert(!BrisaStorageCommand.IsClientImageName("wiresock-client-service"));
        Assert(!BrisaStorageCommand.IsClientImageName("discord"));
        Assert(BrisaStorageCommand.ServiceStateFromCode(1) == BrisaStorageCommand.ServiceState.Stopped);
        foreach (var code in new uint[] { 2, 3, 4, 5, 6, 7, 8, 0 })
            Assert(BrisaStorageCommand.ServiceStateFromCode(code) != BrisaStorageCommand.ServiceState.Stopped);
        Assert(BrisaStorageCommand.ServiceStateFromCode(4) == BrisaStorageCommand.ServiceState.Running);
        Assert(BrisaStorageCommand.ServiceStateFromCode(99) == BrisaStorageCommand.ServiceState.Unknown);
    }),
    ("traffic source looks for a tunnel at most every five seconds", () =>
    {
        var now = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var scans = 0;
        var source = new InterfaceTrafficSource(() => { scans++; return Array.Empty<System.Net.NetworkInformation.NetworkInterface>(); }, () => now);
        Assert(source.Read() is null && scans == 1);
        for (var second = 1; second <= 4; second++) { now = now.AddSeconds(1); Assert(source.Read() is null); }
        Assert(scans == 1);
        now = now.AddSeconds(1);
        Assert(source.Read() is null && scans == 2);
    }),
    ("traffic source notices a tunnel that went down", () =>
    {
        var now = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var up = true;
        // Each enumeration returns new objects whose status is fixed at creation, like Windows does.
        var source = new InterfaceTrafficSource(() => new[] { new FakeAdapter("t1", "WireSock Virtual Adapter", up ? System.Net.NetworkInformation.OperationalStatus.Up : System.Net.NetworkInformation.OperationalStatus.Down, 100, 40) }, () => now);
        Assert(source.Read() == new TrafficReading(100, 40));
        up = false;
        now = now.AddSeconds(5);
        Assert(source.Read() is null);
    }),
    ("traffic source reads a cached tunnel without rescanning", () =>
    {
        var now = new DateTime(2026, 1, 1, 0, 0, 0, DateTimeKind.Utc);
        var scans = 0;
        var source = new InterfaceTrafficSource(() => { scans++; return new[] { new FakeAdapter("t1", "WireSock Virtual Adapter", System.Net.NetworkInformation.OperationalStatus.Up, 7, 3) }; }, () => now);
        for (var second = 0; second < 5; second++) { Assert(source.Read() == new TrafficReading(7, 3)); now = now.AddSeconds(1); }
        Assert(scans == 1);
    }),
    ("idless startup failures remain readable", () =>
    {
        var frame = NdjsonProtocol.ParseResponse("{\"id\":\"\",\"ok\":false,\"code\":\"INIT_DATA_DIR_INVALID\",\"result\":{},\"error\":\"safe fixture\"}");
        Assert(frame.Id == "" && !frame.Ok);
    }),
    ("connected state disconnects", () =>
    {
        var state = HomeState.FromSnapshot(new(true, false, true, true, "u", new("s", "BR")));
        Assert(state.Phase == ConnectionPhase.Connected && state.PrimaryLabel == "Disconnect" && state.PrimaryEnabled);
    }),
    ("unverified owned tunnel offers Disconnect without claiming Connected", () =>
    {
        var snapshot = JsonSerializer.Deserialize<NativeSnapshot>("{\"connected\":false,\"tunnelActive\":true,\"externalTunnel\":false,\"reliable\":true,\"signedIn\":false,\"username\":\"\",\"route\":null}", new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
        var state = HomeState.FromSnapshot(snapshot);
        Assert(state.StatusText != "Connected" && state.PrimaryLabel == "Disconnect" && state.PrimaryEnabled);
        var backend = new UiTestBackendClient(snapshot);
        ExitGuard.StopOwnedAsync(backend, false).GetAwaiter().GetResult();
        Assert(backend.Commands.Contains("disconnect"));
    }),
    ("external tunnel blocks mutations", () =>
    {
        var state = HomeState.FromSnapshot(new(false, true, true, false, "", null));
        Assert(state.Phase == ConnectionPhase.Blocked && !state.PrimaryEnabled && state.Detail!.Contains("Another app"));
    }),
    ("unreliable inspection fails closed", () => Assert(!HomeState.FromSnapshot(new(false, false, false, false, "", null)).PrimaryEnabled)),
    ("mixed ownership keeps the app open instead of exiting", () =>
    {
        var snapshot = new NativeSnapshot(false, true, true, true, "u", null, OwnedTunnelPresent: true);
        var state = HomeState.FromSnapshot(snapshot);
        Assert(state.Phase == ConnectionPhase.Blocked && !state.PrimaryEnabled && state.Detail!.Contains("still running alongside"));
        var backend = new UiTestBackendClient(snapshot);
        Throws<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(backend, false).GetAwaiter().GetResult());
        Assert(!backend.Commands.Contains("disconnect"));
    }),
    ("unreliable but positively owned never exits or connects", () =>
    {
        var snapshot = new NativeSnapshot(false, false, false, true, "u", null, OwnedTunnelPresent: true);
        var state = HomeState.FromSnapshot(snapshot);
        Assert(!state.PrimaryEnabled && state.Detail!.Contains("may still be running"));
        var backend = new UiTestBackendClient(snapshot);
        Throws<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(backend, false).GetAwaiter().GetResult());
        Assert(!backend.Commands.Contains("disconnect"));
    }),
    ("an unknown installer lets the app exit instead of trapping the user", () =>
    {
        // installerUnknown forces every snapshot to be unreliable. Refusing exit then leaves
        // Task Manager as the only way out, after telling the user to restart Brisa.
        var snapshot = new NativeSnapshot(false, false, false, true, "u", null, InspectionReliable: true, InstallerUnknown: true);
        var state = HomeState.FromSnapshot(snapshot);
        Assert(state.Phase == ConnectionPhase.Blocked && state.Detail!.Contains("installation status is unknown"));
        Assert(!state.Detail.Contains("administrator"));
        var backend = new UiTestBackendClient(snapshot) { RefuseCancel = true };
        var decision = ExitGuard.DecideAsync(backend, true).GetAwaiter().GetResult();
        Assert(decision.Warning is not null && !decision.SafeToApplyUpdate);
        Assert(!backend.Commands.Contains("disconnect"));
    }),
    ("limited access offers Restart as administrator and is not an error", () =>
    {
        var snapshot = new NativeSnapshot(false, false, false, false, "", null, RequiresElevation: true);
        var state = HomeState.FromSnapshot(snapshot);
        Assert(state.Phase == ConnectionPhase.Limited && state.PrimaryEnabled && state.CanRestartElevated && state.PrimaryLabel == "Restart as administrator");
        Assert(state.Detail!.Contains("administrator") && !state.StartupFailed);
        // A tunnel that may be ours keeps the button off: a restart must not orphan its supervision.
        var running = HomeState.FromSnapshot(new NativeSnapshot(false, false, true, true, "u", null, OwnedTunnelPresent: true, RequiresElevation: true));
        Assert(running.Phase == ConnectionPhase.Limited && !running.PrimaryEnabled && !running.CanRestartElevated);
    }),
    ("optimizing has its own busy text and disables the primary action", () =>
    {
        var snapshot = new NativeSnapshot(false, false, true, true, "u", null);
        var state = new HomeState(ConnectionPhase.Optimizing, snapshot, "Choosing the best route for your selection…");
        Assert(state.StatusText == "Optimizing route…");
        Assert(!state.PrimaryEnabled);
        // The snapshot itself is idle: only the phase says an operation is running, so the
        // state must not be mistaken for a fresh Disconnected observation.
        Assert(HomeState.FromSnapshot(snapshot).Phase == ConnectionPhase.Disconnected);
    }),
    ("hasOwnedTunnel round-trips once and old JSON still loads", () =>
    {
        var json = JsonSerializer.Serialize(new NativeSnapshot(false, true, true, true, "u", null, OwnedTunnelPresent: true),
            new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
        Assert(json.Contains("\"hasOwnedTunnel\":true"));
        Assert(json.Split("\"hasOwnedTunnel\"").Length == 2);
        var old = JsonSerializer.Deserialize<NativeSnapshot>(
            "{\"connected\":false,\"tunnelActive\":false,\"externalTunnel\":false,\"reliable\":true,\"signedIn\":true,\"username\":\"u\",\"route\":null}",
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
        Assert(!old.HasOwnedTunnel && !old.RequiresElevation);
    }),
    ("ndjson parses exact envelope", () =>
    {
        var frame = NdjsonProtocol.ParseResponse("{\"id\":\"a\",\"ok\":true,\"result\":{\"success\":true}}");
        Assert(frame.Id == "a" && frame.Ok && frame.Result.GetProperty("success").GetBoolean());
        Throws<InvalidDataException>(() => NdjsonProtocol.ParseResponse("{\"id\":\"a\"}\n{}"));
        Throws<InvalidDataException>(() => NdjsonProtocol.ParseResponse("not json"));
    }),
    ("ndjson recovers only an unambiguous request id", () =>
    {
        Assert(NdjsonProtocol.TryRecoverRequestId("{\"id\":\"a\",\"ok\":true}", out var recovered) && recovered == "a");
        // Duplicate or non-string ids are ambiguous: the frame must not be attributed.
        Assert(!NdjsonProtocol.TryRecoverRequestId("{\"id\":\"a\",\"id\":\"b\"}", out _));
        Assert(!NdjsonProtocol.TryRecoverRequestId("{\"id\":7}", out _));
        Assert(!NdjsonProtocol.TryRecoverRequestId("{\"id\":\"  \"}", out _));
        Assert(!NdjsonProtocol.TryRecoverRequestId("{\"ok\":true}", out _));
        Assert(!NdjsonProtocol.TryRecoverRequestId("[{\"id\":\"a\"}]", out _));
        Assert(!NdjsonProtocol.TryRecoverRequestId("not json", out _));
        // An oversized frame is never re-parsed.
        Assert(!NdjsonProtocol.TryRecoverRequestId("{\"id\":\"a\",\"pad\":\"" + new string('x', NdjsonProtocol.MaxResponseCharacters) + "\"}", out _));
    }),
    ("ndjson request keeps secrets in framed payload", () =>
    {
        var frame = NdjsonProtocol.SerializeRequest("id-1", "login", new { username = "user", password = "private", twoFactorCode = "123456" });
        Assert(!frame.Contains('\n') && !frame.Contains('\r'));
        using var json = JsonDocument.Parse(frame);
        Assert(json.RootElement.GetProperty("command").GetString() == "login" && json.RootElement.GetProperty("payload").GetProperty("password").GetString() == "private");
    }),
    ("optional request fields are omitted instead of rejected nulls", () =>
    {
        var frame = NdjsonProtocol.SerializeRequest("optional", "login", new { username = "fixture", password = "fixture-only", twoFactorCode = (string?)null, humanVerificationToken = (string?)null });
        using var json = JsonDocument.Parse(frame);
        Assert(!json.RootElement.GetProperty("payload").TryGetProperty("twoFactorCode", out _));
        Assert(!json.RootElement.GetProperty("payload").TryGetProperty("humanVerificationToken", out _));
    }),
    ("temporary WebView profiles are cleaned after file locks release", () =>
    {
        var root = Path.Combine(Environment.GetEnvironmentVariable("TMPDIR") ?? Path.GetTempPath(), "native-cleanup-test-" + Guid.NewGuid().ToString("N"));
        var profile = Path.Combine(root, Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(profile);
        var file = Path.Combine(profile, "synthetic-cache");
        File.WriteAllText(file, "fixture-only");
        using (var held = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            VerificationProfileStore.Cleanup(root);
            Assert(Directory.Exists(profile));
        }
        VerificationProfileStore.Cleanup(root);
        Assert(!Directory.Exists(profile));
        Directory.Delete(root);
    }),
    ("failed startup offers Exit instead of a disabled Connect", () =>
    {
        var state = new HomeState(ConnectionPhase.Error, null);
        Assert(state.PrimaryEnabled && state.PrimaryLabel == "Exit Brisa");
    }),
    ("idle exit is allowed when the backend never started", () =>
    {
        ExitGuard.StopOwnedAsync(new UnavailableBackendClient(), false).GetAwaiter().GetResult();
    }),
    ("exit disconnects only the native-owned tunnel", () =>
    {
        var backend = new UiTestBackendClient(new(true, false, true, true, "fixture", null));
        ExitGuard.StopOwnedAsync(backend, true).GetAwaiter().GetResult();
        Assert(!backend.SnapshotAsync().Result.Connected && backend.Commands.Contains("disconnect"));
        var external = new UiTestBackendClient(new(false, true, true, false, "", null));
        ExitGuard.StopOwnedAsync(external, false).GetAwaiter().GetResult();
        Assert(!external.Commands.Contains("disconnect"));
    }),
    ("exit fails closed for an unreliable connected final snapshot", () =>
    {
        var backend = new UiTestBackendClient(new(true, false, false, false, "", null));
        Throws<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(backend, false).GetAwaiter().GetResult());
        Assert(!backend.Commands.Contains("disconnect"));
    }),
    ("exit allows a timed-out cancellation when no operation may be active", () =>
    {
        var backend = new DelayedCancelBackend();
        var first = ExitGuard.StopOwnedAsync(backend, false);
        Assert(!first.GetAwaiter().GetResult());
        // The retry joins the same cancellation attempt instead of starting another one.
        var retry = ExitGuard.StopOwnedAsync(backend, false);
        Assert(backend.CancelCalls == 1 && !retry.IsCompleted);
        backend.ReleaseCancel.TrySetResult();
        retry.GetAwaiter().GetResult();
        Assert(backend.CancelCalls == 1 && backend.PeakCancellations == 1);
    }),
    ("exit guard copy is localized and keeps the old English text", () =>
    {
        var loc = Brisa.Localization.LocalizationManager.Current;
        var before = loc.Language;
        try
        {
            loc.Apply(Brisa.Localization.LocalizationManager.English);

            var unknown = new UiTestBackendClient(new NativeSnapshot(false, false, false, true, "u", null, InspectionReliable: true, InstallerUnknown: true)) { RefuseCancel = true };
            var decision = ExitGuard.DecideAsync(unknown, true).GetAwaiter().GetResult();
            Assert(decision.Warning == "WireSock installation status is unknown, and a WireSock installer window may still be open. Discord was closed. Exit Brisa anyway? Check the tunnel before reconnecting.");

            var unverified = Capture<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(new UiTestBackendClient(new(true, false, false, false, "", null)), false).GetAwaiter().GetResult());
            Assert(unverified.Message == "Tunnel ownership could not be verified. The app will stay open.");

            var mixed = Capture<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(new UiTestBackendClient(new NativeSnapshot(false, true, true, true, "u", null, OwnedTunnelPresent: true)), false).GetAwaiter().GetResult());
            Assert(mixed.Message == "Brisa's tunnel is still running alongside another WireSock tunnel. Close the other tunnel and retry exiting. Brisa will stay open.");

            // The failed-stop and unconfirmed-disconnect paths are unreachable with the fixture
            // backend (it always stops cleanly), so those two keys are checked at the resource.
            Assert(loc["ExitGuardStopFailed"] == "The native tunnel could not be stopped safely. The app will stay open.");
            Assert(loc["ExitGuardDisconnectUnconfirmed"] == "Disconnection could not be confirmed. The app will stay open.");

            loc.Apply(Brisa.Localization.LocalizationManager.PortugueseBrazil);

            var decisionPt = ExitGuard.DecideAsync(new UiTestBackendClient(new NativeSnapshot(false, false, false, true, "u", null, InspectionReliable: true, InstallerUnknown: true)) { RefuseCancel = true }, true).GetAwaiter().GetResult();
            Assert(decisionPt.Warning == loc["ExitGuardInstallerUnknown"]);
            Assert(decisionPt.Warning != "WireSock installation status is unknown, and a WireSock installer window may still be open. Discord was closed. Exit Brisa anyway? Check the tunnel before reconnecting.");

            Assert(Capture<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(new UiTestBackendClient(new(true, false, false, false, "", null)), false).GetAwaiter().GetResult()).Message == loc["ExitGuardOwnershipUnverified"]);
            Assert(Capture<InvalidOperationException>(() => ExitGuard.StopOwnedAsync(new UiTestBackendClient(new NativeSnapshot(false, true, true, true, "u", null, OwnedTunnelPresent: true)), false).GetAwaiter().GetResult()).Message == loc["ExitGuardMixedTunnel"]);

            Assert(loc["ExitGuardStopFailed"] != "The native tunnel could not be stopped safely. The app will stay open.");
            Assert(loc["ExitGuardDisconnectUnconfirmed"] != "Disconnection could not be confirmed. The app will stay open.");
        }
        finally { loc.Apply(before); }
    }),
    ("malformed verification fields are rejected without throwing", () =>
    {
        VerificationPolicy.TryParseChallenge("https://vpn-api.proton.me/core/v4/captcha?Token=abc123", out var challenge);
        Assert(!VerificationPolicy.TryParseMessage("{\"type\":42}", challenge!, challenge!.Url.AbsoluteUri, out _));
        Assert(!VerificationPolicy.TryParseMessage("{\"type\":\"proton_captcha\",\"token\":42}", challenge!, challenge.Url.AbsoluteUri, out _));
    }),
    ("ownership challenge is exact", () =>
    {
        const string url = "https://verify.proton.me/?token=CHALLENGE&methods=ownership-email%2Cownership-sms&embed=1&vpn=1";
        Assert(VerificationPolicy.TryParseChallenge(url, out var challenge) && challenge!.Methods.SequenceEqual(["ownership-email", "ownership-sms"]));
        Assert(!VerificationPolicy.TryParseChallenge(url.Replace("https://", "http://"), out _));
        Assert(!VerificationPolicy.TryParseChallenge(url + "&next=https://evil.test", out _));
        Assert(!VerificationPolicy.IsExactNavigation("https://verify.proton.me/", challenge!));
    }),
    ("captcha challenge host and query are exact", () =>
    {
        Assert(VerificationPolicy.TryParseChallenge("https://vpn-api.proton.me/core/v4/captcha?Token=abc123", out _));
        Assert(!VerificationPolicy.TryParseChallenge("https://proton.me/core/v4/captcha?Token=abc123", out _));
        Assert(!VerificationPolicy.TryParseChallenge("https://vpn-api.proton.me/core/v4/captcha?Token=abc123&x=1", out _));
        Assert(!VerificationPolicy.TryParseChallenge("https://user@vpn-api.proton.me/core/v4/captcha?Token=abc123", out _));
    }),
    ("serialized ownership message validates source and method", () =>
    {
        VerificationPolicy.TryParseChallenge("https://verify.proton.me/?token=CHALLENGE&methods=ownership-email%2Cownership-sms&embed=1&vpn=1", out var challenge);
        var json = JsonSerializer.Serialize(new { type = "HUMAN_VERIFICATION_SUCCESS", payload = new { token = "opaque", type = "ownership-email" } });
        const string source = "https://verify.proton.me/?token=CHALLENGE&methods=ownership-email%2Cownership-sms&embed=1&vpn=1";
        Assert(VerificationPolicy.TryParseMessage(json, challenge!, source, out var answer) && answer!.Method == "ownership-email");
        Assert(!VerificationPolicy.TryParseMessage(json, challenge!, "https://evil.test/", out _));
        Assert(!VerificationPolicy.TryParseMessage(json.Replace("ownership-email", "push"), challenge!, source, out _));
    }),
    ("captcha message binds token prefix", () =>
    {
        VerificationPolicy.TryParseChallenge("https://vpn-api.proton.me/core/v4/captcha?Token=abc123", out var challenge);
        const string source = "https://vpn-api.proton.me/core/v4/captcha?Token=abc123";
        Assert(VerificationPolicy.TryParseMessage("{\"type\":\"proton_captcha\",\"token\":\"abc123:answer\"}", challenge!, source, out _));
        Assert(!VerificationPolicy.TryParseMessage("{\"type\":\"proton_captcha\",\"token\":\"other:answer\"}", challenge!, source, out _));
    }),
    ("isolated launches disable all updater work", () =>
    {
        Assert(!UpdateLaunchPolicy.ShouldStart(["--ui-test"]));
        Assert(!UpdateLaunchPolicy.ShouldStart(["--smoke-test", "fixture.png"]));
        Assert(UpdateLaunchPolicy.ShouldStart([]));
    }),
    ("only newer semantic release versions are staged", () =>
    {
        var older = new FixtureUpdateClient("0.1.0-beta.1", "0.1.0-alpha.9");
        using (var service = new UpdateService(older, TimeSpan.FromHours(6)))
            service.CheckNowAsync().GetAwaiter().GetResult();
        Assert(older.DownloadCalls == 0);

        var newer = new FixtureUpdateClient("0.1.0-beta.1", "0.1.0-beta.2");
        using (var service = new UpdateService(newer, TimeSpan.FromHours(6)))
            service.CheckNowAsync().GetAwaiter().GetResult();
        Assert(newer.DownloadCalls == 1);
    }),
    ("updater checks are single flight", () =>
    {
        var client = new FixtureUpdateClient("0.1.0-beta.1", "0.1.0-beta.2") { HoldCheck = true };
        using var service = new UpdateService(client, TimeSpan.FromHours(6));
        var first = service.CheckNowAsync();
        client.CheckStarted.Task.Wait(TimeSpan.FromSeconds(2));
        var second = service.CheckNowAsync();
        second.GetAwaiter().GetResult();
        Assert(client.CheckCalls == 1 && !first.IsCompleted);
        client.ReleaseCheck.TrySetResult();
        first.GetAwaiter().GetResult();
    }),
    ("updater lifetime is cancellable and cadence is six hours", () =>
    {
        Assert(UpdateService.DefaultCheckInterval == TimeSpan.FromHours(6));
        var client = new FixtureUpdateClient("0.1.0-beta.1", null) { HoldCheck = true };
        var service = new UpdateService(client, TimeSpan.FromHours(6));
        service.Start();
        Assert(client.CheckStarted.Task.Wait(TimeSpan.FromSeconds(2)));
        service.DisposeAsync().AsTask().Wait(TimeSpan.FromSeconds(2));
        Assert(client.CheckCancelled);
    }),
    ("updater status never exposes exception details", () =>
    {
        var client = new FixtureUpdateClient("0.1.0-beta.1", null) { Failure = new InvalidOperationException("secret fixture path C:\\private\\token") };
        using var service = new UpdateService(client, TimeSpan.FromHours(6));
        service.CheckNowAsync().GetAwaiter().GetResult();
        Assert(service.Status.Phase == UpdatePhase.Error);
        Assert(!service.Status.Message.Contains("private", StringComparison.OrdinalIgnoreCase));
    }),
    ("the panel numbers keep three significant figures", () =>
    {
        Assert(MetricsFormat.Rate(430_000) == "430 KB/s");
        Assert(MetricsFormat.Rate(92_100) == "92.1 KB/s");
        Assert(MetricsFormat.Rate(9_070) == "9.07 KB/s");
        Assert(MetricsFormat.Rate(842) == "842 B/s");
    }),
    ("units switch at one thousand, not one thousand and twenty-four", () =>
    {
        Assert(MetricsFormat.Size(999) == "999 B");
        Assert(MetricsFormat.Size(1_000) == "1.00 KB");
        Assert(MetricsFormat.Size(1_600_000) == "1.60 MB");
        Assert(MetricsFormat.Size(82_500_000) == "82.5 MB");
        Assert(MetricsFormat.Size(1_250_000_000) == "1.25 GB");
    }),
    ("the duration switches to hours at the boundary", () =>
    {
        Assert(MetricsFormat.Duration(TimeSpan.FromSeconds(65)) == "1:05");
        Assert(MetricsFormat.Duration(TimeSpan.FromMinutes(59.5)) == "59:30");
        Assert(MetricsFormat.Duration(TimeSpan.FromMinutes(60)) == "1:00:00");
        Assert(MetricsFormat.Duration(TimeSpan.FromMinutes(65)) == "1:05:00");
        Assert(MetricsFormat.Duration(TimeSpan.FromHours(12.5)) == "12:30:00");
    }),
    ("an English UI never formats numbers with a comma decimal", () =>
    {
        Assert(!MetricsFormat.Size(26_100_000).Contains(','));
        Assert(!MetricsFormat.Rate(907_900).Contains(','));
    }),
    ("a Portuguese UI formats numbers with a comma decimal", () =>
    {
        var loc = Brisa.Localization.LocalizationManager.Current;
        var before = loc.Language;
        loc.Apply(Brisa.Localization.LocalizationManager.PortugueseBrazil);
        Assert(MetricsFormat.Size(26_100_000).Contains(','));
        Assert(MetricsFormat.Rate(1_310_000).Contains(','));
        Assert(MetricsFormat.Duration(TimeSpan.FromMinutes(5)) == "5:00");
        loc.Apply(before);
    }),
    ("backend text never shows English prose to a Portuguese interface", () =>
    {
        var loc = Brisa.Localization.LocalizationManager.Current;
        var before = loc.Language;
        loc.Apply(Brisa.Localization.LocalizationManager.PortugueseBrazil);
        Assert(Brisa.Localization.BackendText.For("MUTATION_BUSY", "ignored") == "Outra operação do serviço nativo ainda está em andamento.");
        // A code the table does not know must not leak the backend's English sentence into pt-BR.
        var unknown = Brisa.Localization.BackendText.For("NOT_A_REAL_CODE", "English fallback.");
        Assert(unknown != "English fallback.");
        Assert(unknown == loc["BackendUnknown"] + " (NOT_A_REAL_CODE)");
        loc.Apply(Brisa.Localization.LocalizationManager.English);
        Assert(Brisa.Localization.BackendText.For("MUTATION_BUSY", "ignored") == "Another native backend operation is still running.");
        Assert(Brisa.Localization.BackendText.For("NOT_A_REAL_CODE", "English fallback.") == "English fallback.");
        loc.Apply(before);
    }),
    ("backend fallback displays only safe diagnostic codes and keeps known translations", () =>
    {
        var loc = Brisa.Localization.LocalizationManager.Current;
        var before = loc.Language;
        try
        {
            foreach (var language in new[] { Brisa.Localization.LocalizationManager.PortugueseBrazil, Brisa.Localization.LocalizationManager.English })
            {
                loc.Apply(language);
                Assert(Brisa.Localization.BackendText.For(null, null) == loc["BackendUnknown"] + " (NO_CODE)");
                Assert(Brisa.Localization.BackendText.For("MUTATION_BUSY", "ignored") == loc["Backend.MUTATION_BUSY"]);
                foreach (var unsafeCode in new[] { "C:\\private\\fixture", "lowercase", "AB", "UNKNOWN\n", new string('A', 49) })
                    Assert(Brisa.Localization.BackendText.For(unsafeCode, null) == loc["BackendUnknown"] + " (NO_CODE)");
            }
            loc.Apply(Brisa.Localization.LocalizationManager.English);
            Assert(Brisa.Localization.BackendText.For(null, "English fallback.") == "English fallback.");
        }
        finally { loc.Apply(before); }
    }),
    ("every code the backend can emit has a string in both languages", () =>
    {
        // O contrato é: um código novo no backend sem tradução vira uma mensagem genérica, sem a
        // causa nem a orientação. Este teste percorre todos os módulos, não só backend.mjs, e falha
        // quando o backend cresce um código sem string.
        var root = new DirectoryInfo(AppContext.BaseDirectory);
        while (root is not null && !Directory.Exists(Path.Combine(root.FullName, "backend", "src")))
            root = root.Parent;
        Assert(root is not null);
        var backend = Path.Combine(root!.FullName, "backend", "src");
        var codes = new HashSet<string>(StringComparer.Ordinal);
        // Toda tabela congelada de mensagens conta, com ou sem nome: a de compatibilidade do Discord
        // é `const messages` e passou por fora da varredura por nome.
        var tables = @"Object\.freeze\(\{(?<body>.*?)\n\}\);";
        var literals = @"code\s*[:=]\s*""(?<code>[A-Z][A-Z_0-9]{2,})""";
        // Códigos que viajam como argumento de construtor, e não como campo.
        var thrown = @"new\s+\w*Error\(\s*""(?<code>[A-Z][A-Z_0-9]{2,})""\s*\)";
        foreach (var file in Directory.EnumerateFiles(backend, "*.mjs", SearchOption.AllDirectories)
                     .Concat(Directory.EnumerateFiles(backend, "*.ts", SearchOption.AllDirectories)))
        {
            var source = File.ReadAllText(file);
            foreach (System.Text.RegularExpressions.Match table in System.Text.RegularExpressions.Regex.Matches(
                         source, tables, System.Text.RegularExpressions.RegexOptions.Singleline))
                foreach (System.Text.RegularExpressions.Match entry in System.Text.RegularExpressions.Regex.Matches(
                             table.Groups["body"].Value, @"\n  (?<code>[A-Z][A-Z_0-9]{2,}):"))
                    codes.Add(entry.Groups["code"].Value);
            foreach (System.Text.RegularExpressions.Match literal in System.Text.RegularExpressions.Regex.Matches(source, literals))
                codes.Add(literal.Groups["code"].Value);
            foreach (System.Text.RegularExpressions.Match error in System.Text.RegularExpressions.Regex.Matches(source, thrown))
                codes.Add(error.Groups["code"].Value);
        }
        // Códigos que nascem na interface, e não no backend: sem tradução, o usuário perde a
        // orientação de recuperação. A varredura do backend nunca os encontra.
        var uiCodes = @"new\(false,\s*""(?<code>[A-Z][A-Z_0-9]{2,})""";
        var brisa = Path.Combine(root!.FullName, "src", "Brisa");
        foreach (var file in Directory.EnumerateFiles(brisa, "*.cs", SearchOption.AllDirectories))
        {
            if (file.Contains($"{Path.DirectorySeparatorChar}obj{Path.DirectorySeparatorChar}")
                || file.Contains($"{Path.DirectorySeparatorChar}bin{Path.DirectorySeparatorChar}")) continue;
            var source = File.ReadAllText(file);
            foreach (System.Text.RegularExpressions.Match uiCode in System.Text.RegularExpressions.Regex.Matches(source, uiCodes))
                codes.Add(uiCode.Groups["code"].Value);
        }
        // Códigos de plataforma que nunca chegam a uma mensagem do produto.
        codes.Remove("ABORT_ERR");
        // Startup codes accompany the existing localized service message as diagnostic ids.
        codes.ExceptWith(StartupDiagnostics.Codes);
        Assert(codes.Count > 50);
        // Os dois códigos que a varredura anterior perdia: eles existem só na tabela sem nome e no
        // construtor do erro de compatibilidade, então a cobertura precisa provar que os achou.
        foreach (var required in new[] { "DISCORD_UNAVAILABLE", "DISCORD_CHANGED", "DISCORD_CHECK_FAILED", "START_FAILED_UNCLASSIFIED" })
            if (!codes.Contains(required)) throw new Exception("the scan must discover " + required);
        var localization = Path.Combine(root!.FullName, "src", "Brisa", "Localization");
        var missing = new List<string>();
        foreach (var file in new[] { "Strings.resx", "Strings.pt-BR.resx" })
        {
            var text = File.ReadAllText(Path.Combine(localization, file));
            foreach (var code in codes)
                if (!text.Contains($"\"Backend.{code}\"", StringComparison.Ordinal)) missing.Add($"{file}: {code}");
        }
        if (missing.Count > 0) throw new Exception("missing translations: " + string.Join(", ", missing));
    }),
    ("WebView2 recovery is offered only for the unavailable verification", () =>
    {
        var loc = Brisa.Localization.LocalizationManager.Current;
        var before = loc.Language;
        try
        {
            Assert(Brisa.Localization.BackendText.RecoveryUrl("VERIFICATION_UNAVAILABLE") == Brisa.Localization.BackendText.WebView2DownloadUrl);
            Assert(Brisa.Localization.BackendText.RecoveryUrl("VERIFICATION_TIMEOUT") is null);
            Assert(Brisa.Localization.BackendText.RecoveryUrl(null) is null);
            var codes = new[] { "VERIFICATION_UNAVAILABLE", "VERIFICATION_LIMIT", "SDK_INSTALLER_STILL_OPEN", "CONNECT_TIMEOUT", "VERIFICATION_TIMEOUT", "UI_BUSY" };
            var english = new Dictionary<string, string>();
            var portuguese = new Dictionary<string, string>();
            loc.Apply(Brisa.Localization.LocalizationManager.English);
            foreach (var code in codes) english[code] = loc[$"Backend.{code}"];
            english["WebView2RecoveryPrompt"] = loc["WebView2RecoveryPrompt"];
            loc.Apply(Brisa.Localization.LocalizationManager.PortugueseBrazil);
            foreach (var code in codes) portuguese[code] = loc[$"Backend.{code}"];
            portuguese["WebView2RecoveryPrompt"] = loc["WebView2RecoveryPrompt"];
            foreach (var key in english.Keys)
            {
                Assert(!string.IsNullOrWhiteSpace(english[key]) && english[key] != key);
                Assert(!string.IsNullOrWhiteSpace(portuguese[key]) && portuguese[key] != key);
                Assert(english[key] != portuguese[key]);
            }
            var shown = Brisa.Localization.BackendText.For("VERIFICATION_UNAVAILABLE", "ignored");
            Assert(shown.Contains("WebView2", StringComparison.Ordinal));
            Assert(!shown.Contains("Something went wrong", StringComparison.Ordinal));
        }
        finally { loc.Apply(before); }
    }),
    ("a retained error state follows the language without a refresh", () =>
    {
        // O estado de erro guarda uma chave, então o texto muda com o idioma mesmo sem um snapshot
        // novo: antes ele guardava a frase já traduzida e ficava no idioma antigo.
        var loc = Brisa.Localization.LocalizationManager.Current;
        var before = loc.Language;
        loc.Apply(Brisa.Localization.LocalizationManager.PortugueseBrazil);
        var state = new Brisa.Models.HomeState(Brisa.Models.ConnectionPhase.Error, null, "ServiceTimeout");
        var portuguese = state.Detail;
        Assert(portuguese == loc["ServiceTimeout"] && portuguese != "ServiceTimeout");
        loc.Apply(Brisa.Localization.LocalizationManager.English);
        Assert(state.Detail == loc["ServiceTimeout"]);
        Assert(state.Detail != portuguese);
        Assert(state.StatusText == loc["StatusError"]);
        loc.Apply(before);
    }),
    ("the system language survives a language switch", () =>
    {
        // Apply rewrites the process culture, so reading CurrentUICulture after it would return the
        // user's choice instead of the Windows language. The captured value must not move.
        var loc = Brisa.Localization.LocalizationManager.Current;
        var system = Brisa.Localization.LocalizationManager.SystemLanguage();
        var before = loc.Language;
        loc.Apply(Brisa.Localization.LocalizationManager.PortugueseBrazil);
        Assert(Brisa.Localization.LocalizationManager.SystemLanguage() == system);
        Assert(loc.Apply("system") == true || loc.Language == system);
        Assert(loc.Language == system);
        loc.Apply(before);
    }),
};
tests = [.. tests, .. NotificationTests.All(), .. StartupTests.All()];

var failures = new List<string>();
foreach (var test in tests) try { test.Run(); Console.WriteLine($"PASS {test.Name}"); } catch (Exception ex) { failures.Add($"FAIL {test.Name}: {ex.Message}"); }
foreach (var failure in failures) Console.Error.WriteLine(failure);
        // Finding 3: a visible vendor installer must not be cancelled by the three-minute limit,
        // and the hard ceiling must still bound the wait.
        var start = new DateTime(2026, 1, 1, 12, 0, 0, DateTimeKind.Utc);
        Assert(InstallerDeadline.Decide(start, TimeSpan.FromSeconds(30), start.AddMinutes(2), true) == InstallerDeadline.Expiry.None);
        Assert(InstallerDeadline.Decide(start, TimeSpan.FromMinutes(3), start.AddMinutes(4), false) == InstallerDeadline.Expiry.Connect);
        Assert(InstallerDeadline.Decide(start, TimeSpan.FromMinutes(29), start.AddMinutes(31), true) == InstallerDeadline.Expiry.Ceiling);
        // The poll cadence can be about 2.4 s per tick, so the grace must cover a slow poll.
        Assert(InstallerDeadline.IsInstallerActive(start, start.AddSeconds(5)));
        Assert(!InstallerDeadline.IsInstallerActive(start, start.AddSeconds(7)));
        Assert(InstallerDeadline.InstallerGrace >= TimeSpan.FromSeconds(6));
        Assert(!InstallerDeadline.IsInstallerActive(null, start));

Console.WriteLine($"{tests.Length - failures.Count}/{tests.Length} tests passed");
return failures.Count == 0 ? 0 : 1;

static void Assert(bool condition) { if (!condition) throw new InvalidOperationException("assertion failed"); }
static void Throws<T>(Action action) where T : Exception { try { action(); } catch (T) { return; } throw new InvalidOperationException($"expected {typeof(T).Name}"); }
static T Capture<T>(Action action) where T : Exception { try { action(); } catch (T ex) { return ex; } throw new InvalidOperationException($"expected {typeof(T).Name}"); }

sealed class FixtureUpdateClient(string currentVersion, string? offeredVersion) : IUpdateClient
{
    public string CurrentVersion { get; } = currentVersion;
    public bool HoldCheck { get; set; }
    public Exception? Failure { get; set; }
    public int CheckCalls { get; private set; }
    public int DownloadCalls { get; private set; }
    public bool CheckCancelled { get; private set; }
    public TaskCompletionSource CheckStarted { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public TaskCompletionSource ReleaseCheck { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);

    public async Task<UpdateRelease?> CheckForUpdatesAsync(CancellationToken cancellationToken)
    {
        CheckCalls++;
        CheckStarted.TrySetResult();
        if (Failure is not null) throw Failure;
        if (HoldCheck)
        {
            try { await ReleaseCheck.Task.WaitAsync(cancellationToken); }
            catch (OperationCanceledException) { CheckCancelled = true; throw; }
        }
        return offeredVersion is null ? null : new UpdateRelease(offeredVersion, offeredVersion);
    }

    public Task DownloadUpdatesAsync(UpdateRelease release, Action<int>? progress, CancellationToken cancellationToken)
    {
        DownloadCalls++;
        progress?.Invoke(100);
        return Task.CompletedTask;
    }

    public bool HasPendingUpdate => DownloadCalls > 0;
    public void PrepareApply(bool restart) { }
}

sealed class DelayedCancelBackend : IBackendClient
{
    public int CancelCalls { get; private set; }
    public int PeakCancellations { get; private set; }
    private int activeCancellations;
    public TaskCompletionSource ReleaseCancel { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public async Task CancelAsync()
    {
        CancelCalls++;
        activeCancellations++;
        PeakCancellations = Math.Max(PeakCancellations, activeCancellations);
        try { await ReleaseCancel.Task; } finally { activeCancellations--; }
    }
    public Task<NativeSnapshot> SnapshotAsync(CancellationToken token = default) => Task.FromResult(new NativeSnapshot(false, false, true, false, "", null));
    public Task<CommandResult> CommandAsync(string command, object payload, CancellationToken token = default) => Task.FromResult(new CommandResult(true));
    public Task<string> DiagnosticsAsync(CancellationToken token = default) => Task.FromResult("Fixture");
    public ValueTask DisposeAsync() => ValueTask.CompletedTask;
}

sealed class FakeAdapter(string id, string description, System.Net.NetworkInformation.OperationalStatus status, long received, long sent) : System.Net.NetworkInformation.NetworkInterface
{
    public override string Id => id;
    public override string Name => description;
    public override string Description => description;
    public override System.Net.NetworkInformation.OperationalStatus OperationalStatus => status;
    public override System.Net.NetworkInformation.IPInterfaceStatistics GetIPStatistics() => new FakeStatistics(received, sent);
}

sealed class FakeStatistics(long received, long sent) : System.Net.NetworkInformation.IPInterfaceStatistics
{
    public override long BytesReceived => received;
    public override long BytesSent => sent;
    public override long IncomingPacketsDiscarded => 0;
    public override long IncomingPacketsWithErrors => 0;
    public override long IncomingUnknownProtocolPackets => 0;
    public override long NonUnicastPacketsReceived => 0;
    public override long NonUnicastPacketsSent => 0;
    public override long OutgoingPacketsDiscarded => 0;
    public override long OutgoingPacketsWithErrors => 0;
    public override long OutputQueueLength => 0;
    public override long UnicastPacketsReceived => 0;
    public override long UnicastPacketsSent => 0;
}
