#nullable disable
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

public static class BrisaStorageCommand
{
    public const string Flag = "--storage-run";
    static readonly string[] Services = { "wiresock-client-service", "wiresock-pro-client-service" };
    const uint ScManagerConnect = 0x0001;
    const uint ServiceQueryStatus = 0x0004;
    const int ScStatusProcessInfo = 0;
    const int ErrorServiceDoesNotExist = 1060;
    const uint ServiceStopped = 1;
    const uint ServiceStartPending = 2;
    const uint ServiceStopPending = 3;
    const uint ServiceRunning = 4;
    const uint ServiceContinuePending = 5;
    const uint ServicePausePending = 6;
    const uint ServicePaused = 7;

    public enum ServiceState { Absent, Stopped, Running, Pending, Paused, Unknown }
    public enum ProcessState { Absent, Present, Unavailable }

    public static bool IsCanonicalCommandPath(string path)
    {
        if (String.IsNullOrWhiteSpace(path) || !Path.IsPathFullyQualified(path)) return false;
        if (path.Length < 4 || path[1] != ':' || path[2] != '\\') return false;
        char drive = path[0];
        if (!((drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z'))) return false;
        if (path.IndexOf('/') >= 0 || path[path.Length - 1] == '\\') return false;
        string[] segments = path.Substring(3).Split('\\');
        foreach (string segment in segments)
        {
            if (segment.Length == 0 || segment == "." || segment == "..") return false;
            char last = segment[segment.Length - 1];
            if (last == ' ' || last == '.') return false;
        }
        return true;
    }

    public static int Run(string[] args)
    {
        if (args == null || args.Length != 3 || !String.Equals(args[0], Flag, StringComparison.OrdinalIgnoreCase)) return 1;
        if (!IsCanonicalCommandPath(args[1])) return 1;
        string full;
        try { full = Path.GetFullPath(args[1]); } catch { return 1; }
        string hash = args[2] == "-" ? null : args[2];
        if (hash != null)
        {
            if (hash.Length != 64) return 1;
            for (int index = 0; index < hash.Length; index++)
            {
                char value = hash[index];
                if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f') || (value >= 'A' && value <= 'F'))) return 1;
            }
        }
        try
        {
            BrisaStorageTransaction.Run(full, true, 0, 0, WireSockQuiet, hash);
            Console.Out.WriteLine("BRISA_STORAGE_OK");
            return 0;
        }
        catch (IOException ex)
        {
            if (ex.Message == "Brisa private data migration conflict.") return 2;
            if (ex.Message == "Foreign storage owner." || ex.Message == "Unprotected storage object." ||
                ex.Message == "Storage object is not a regular file or directory.") return 3;
            return 1;
        }
        catch { return 1; }
    }

    public static bool IsIdle(IReadOnlyList<ServiceState> services, ProcessState process)
    {
        if (process != ProcessState.Absent) return false;
        foreach (ServiceState state in services)
            if (state != ServiceState.Absent && state != ServiceState.Stopped) return false;
        return true;
    }

    public static bool IsClientImageName(string name)
        => String.Equals(name, "wiresock-client", StringComparison.OrdinalIgnoreCase);

    public static ServiceState ServiceStateFromCode(uint state)
    {
        switch (state)
        {
            case ServiceStopped: return ServiceState.Stopped;
            case ServiceRunning: return ServiceState.Running;
            case ServiceStartPending:
            case ServiceStopPending:
            case ServiceContinuePending:
            case ServicePausePending: return ServiceState.Pending;
            case ServicePaused: return ServiceState.Paused;
            default: return ServiceState.Unknown;
        }
    }

    static bool WireSockQuiet()
    {
        var states = new List<ServiceState>(Services.Length);
        foreach (string name in Services) states.Add(QueryService(name));
        return IsIdle(states, QueryClient());
    }

    static ServiceState QueryService(string name)
    {
        IntPtr manager = OpenSCManager(null, null, ScManagerConnect);
        if (manager == IntPtr.Zero) return ServiceState.Unknown;
        try
        {
            IntPtr service = OpenService(manager, name, ServiceQueryStatus);
            if (service == IntPtr.Zero)
                return Marshal.GetLastWin32Error() == ErrorServiceDoesNotExist ? ServiceState.Absent : ServiceState.Unknown;
            try
            {
                int size = Marshal.SizeOf(typeof(ServiceStatusProcess));
                IntPtr buffer = Marshal.AllocHGlobal(size);
                try
                {
                    int needed;
                    if (!QueryServiceStatusEx(service, ScStatusProcessInfo, buffer, size, out needed)) return ServiceState.Unknown;
                    var status = Marshal.PtrToStructure<ServiceStatusProcess>(buffer);
                    return ServiceStateFromCode(status.CurrentState);
                }
                finally { Marshal.FreeHGlobal(buffer); }
            }
            finally { CloseServiceHandle(service); }
        }
        finally { CloseServiceHandle(manager); }
    }

    static ProcessState QueryClient()
    {
        try
        {
            foreach (Process process in Process.GetProcesses())
            {
                try
                {
                    if (IsClientImageName(process.ProcessName))
                        return ProcessState.Present;
                }
                catch { return ProcessState.Unavailable; }
                finally { process.Dispose(); }
            }
            return ProcessState.Absent;
        }
        catch { return ProcessState.Unavailable; }
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ServiceStatusProcess
    {
        public uint ServiceType;
        public uint CurrentState;
        public uint ControlsAccepted;
        public uint Win32ExitCode;
        public uint ServiceSpecificExitCode;
        public uint CheckPoint;
        public uint WaitHint;
        public uint ProcessId;
        public uint ServiceFlags;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenSCManager(string machineName, string databaseName, uint access);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenService(IntPtr manager, string serviceName, uint access);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool QueryServiceStatusEx(IntPtr service, int infoLevel, IntPtr buffer, int bufferSize, out int bytesNeeded);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool CloseServiceHandle(IntPtr handle);
}
