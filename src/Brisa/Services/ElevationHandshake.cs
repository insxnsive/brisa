using System.Security.AccessControl;
using System.Security.Principal;

namespace Brisa.Services;

/// <summary>
/// Two short lived events that let an unelevated Brisa and its elevated relaunch agree on one
/// thing: the child is the same account and is ready to take the mutex. The parent keeps its
/// window and mutex until Ready arrives; Abort tells a waiting child that the parent stayed open.
/// Both carry a protected descriptor for the current user, like the single instance objects.
/// </summary>
internal static class ElevationHandshake
{
    internal const string TokenArgument = "--elevation-token";

    internal static string ReadyName(string sid, int parentPid, string token) =>
        $@"Local\Brisa.ElevatedReady.{sid}.{parentPid}.{token}";

    internal static string AbortName(string sid, int parentPid, string token) =>
        $@"Local\Brisa.ElevatedAbort.{sid}.{parentPid}.{token}";

    /// <summary>Creates a fresh event and reports whether this call created it.</summary>
    internal static EventWaitHandle Create(string name, out bool created)
    {
        var user = WindowsIdentity.GetCurrent().User!;
        var security = new EventWaitHandleSecurity();
        security.SetAccessRuleProtection(true, false);
        security.AddAccessRule(new EventWaitHandleAccessRule(
            user,
            EventWaitHandleRights.Modify | EventWaitHandleRights.Synchronize,
            AccessControlType.Allow));
        return EventWaitHandleAcl.Create(false, EventResetMode.AutoReset, name, out created, security);
    }
}
