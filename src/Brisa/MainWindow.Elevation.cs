using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Security.Principal;
using System.Windows;
using Brisa.Services;

namespace Brisa;

public partial class MainWindow
{
    private EventWaitHandle? _elevationReady;
    private EventWaitHandle? _elevationAbort;
    private Process? _elevationChild;
    private bool _elevationInFlight;
    private bool _elevationExitPending;

    /// <summary>Test seam: replaces the real relaunch so a test never shows a Windows administrator prompt.</summary>
    internal Func<Task>? RestartElevatedOverride { get; init; }

    /// <summary>
    /// Relaunches Brisa with administrator rights. The old window keeps its mutex, activation
    /// listener and UI until the child proves it is the same account and is waiting for the
    /// mutex. Only then does the window exit, and App.OnExit releases the mutex for the child.
    /// A refused prompt, a different account or a missing acknowledgement leaves this window
    /// running. The child waits on Abort as well, so it leaves instead of opening a second copy.
    /// </summary>
    private async Task RestartElevatedAsync()
    {
        var exe = Environment.ProcessPath;
        if (exe is null || !Path.GetFileName(exe).Equals("Brisa.exe", StringComparison.OrdinalIgnoreCase) || !File.Exists(exe)) return;
        // A staged update must be applied by the updater, not while its binaries are being replaced.
        if (_updates?.HasPendingUpdate == true) { RequestUpdateRestart(); return; }
        var sid = WindowsIdentity.GetCurrent().User!.Value;
        var parentPid = Environment.ProcessId;
        var token = Guid.NewGuid().ToString("N");
        EventWaitHandle? ready = null, abort = null;
        try
        {
            ready = ElevationHandshake.Create(ElevationHandshake.ReadyName(sid, parentPid, token), out var createdReady);
            abort = ElevationHandshake.Create(ElevationHandshake.AbortName(sid, parentPid, token), out var createdAbort);
            // A name that already exists, cannot be opened, or is another object type is not ours.
            if (!createdReady || !createdAbort) throw new IOException("Elevation handshake name already exists.");
        }
        catch (Exception ex) when (ex is UnauthorizedAccessException or IOException or WaitHandleCannotBeOpenedException)
        {
            ready?.Dispose(); abort?.Dispose();
            _notice(Localization.LocalizationManager.Current["ElevationCanceled"]);
            return;
        }
        _elevationReady = ready;
        _elevationAbort = abort;
        var info = new ProcessStartInfo
        {
            FileName = exe,
            UseShellExecute = true,
            Verb = "runas",
            WorkingDirectory = Path.GetDirectoryName(exe)!,
        };
        info.ArgumentList.Add("--wait-for-pid");
        info.ArgumentList.Add(parentPid.ToString(CultureInfo.InvariantCulture));
        info.ArgumentList.Add("--expect-user-sid");
        info.ArgumentList.Add(sid);
        info.ArgumentList.Add(ElevationHandshake.TokenArgument);
        info.ArgumentList.Add(token);
        _elevationInFlight = true;
        UpdateActionAvailability();
        try
        {
            Process? child;
            try
            {
                // UAC can wait for a person, so the prompt must not block the dispatcher.
                child = await Task.Run(() => Process.Start(info));
            }
            catch (Win32Exception ex) when (ex.NativeErrorCode == 1223)
            {
                // The user answered No at the prompt.
                AbortElevation();
                _notice(Localization.LocalizationManager.Current["ElevationCanceled"]);
                return;
            }
            catch (Win32Exception)
            {
                AbortElevation();
                _notice(Localization.LocalizationManager.Current["ElevationCanceled"]);
                return;
            }
            if (child is null)
            {
                AbortElevation();
                _notice(Localization.LocalizationManager.Current["ElevationCanceled"]);
                return;
            }
            _elevationChild = child;
            // Same user, already past its SID check, holding the mutex handle, and waiting for
            // our mutex. An exited child means it refused or crashed; keep this window.
            var accepted = await Task.Run(() => ready.WaitOne(TimeSpan.FromSeconds(20)));
            if (!accepted || child.HasExited)
            {
                AbortElevation();
                _notice(Localization.LocalizationManager.Current["ElevationCanceled"]);
                return;
            }
            // OnExit owns the mutex from here; releasing it early is what let the over the
            // shoulder case end with no window at all.
            _elevationExitPending = true;
            RequestExit();
        }
        finally
        {
            _elevationInFlight = false;
            UpdateActionAvailability();
        }
    }

    /// <summary>The child is waiting and the old window stays open. Tell it to leave.</summary>
    private void AbortElevation()
    {
        _elevationExitPending = false;
        try { _elevationAbort?.Set(); } catch (ObjectDisposedException) { }
        if (_elevationChild is { } child && !child.HasExited)
        {
            // Keep the names alive until the child has actually left, so a slow startup cannot
            // open a recycled name and think it still has a predecessor.
            try
            {
                child.EnableRaisingEvents = true;
                child.Exited += (_, _) => Dispatcher.BeginInvoke(ClearElevationHandles);
                return;
            }
            catch (InvalidOperationException) { }
        }
        ClearElevationHandles();
    }

    private void ClearElevationHandles()
    {
        _elevationReady?.Dispose();
        _elevationAbort?.Dispose();
        _elevationReady = null;
        _elevationAbort = null;
        try { _elevationChild?.Dispose(); } catch (InvalidOperationException) { }
        _elevationChild = null;
    }
}
