using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;

public static class BrisaStorageCommand
{
    public const string Flag = "--storage-run";
    static readonly string[] Services = { "wiresock-client-service", "wiresock-pro-client-service" };

    public static int Run(string[] args)
    {
        if (args == null || args.Length != 3 || !String.Equals(args[0], Flag, StringComparison.OrdinalIgnoreCase)) return 1;
        string full;
        try { full = Path.GetFullPath(args[1]); } catch { return 1; }
        if (!Path.IsPathFullyQualified(args[1]) || !String.Equals(full, args[1], StringComparison.OrdinalIgnoreCase)) return 1;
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

    static bool WireSockQuiet()
    {
        foreach (string name in Services)
        {
            if (!ServiceStopped(name)) return false;
        }
        return !ClientRunning();
    }

    static bool ServiceStopped(string name)
    {
        int code;
        string output = Tool(Path.Combine(Environment.SystemDirectory, "sc.exe"), "query \"" + name + "\"", out code);
        if (code == 1060) return true;
        if (code != 0) return false;
        Match match = Regex.Match(output, @"STATE\s*:\s*(\d+)");
        return match.Success && match.Groups[1].Value == "4";
    }

    static bool ClientRunning()
    {
        int code;
        string output = Tool(Path.Combine(Environment.SystemDirectory, "tasklist.exe"), "/FI \"IMAGENAME eq wiresock-client.exe\" /FO CSV /NH", out code);
        if (code != 0) return true;
        return output.IndexOf("wiresock-client.exe", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    static string Tool(string executable, string arguments, out int code)
    {
        code = -1;
        try
        {
            using (var process = Process.Start(new ProcessStartInfo(executable, arguments)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            }))
            {
                if (process == null) return "";
                string output = process.StandardOutput.ReadToEnd();
                process.StandardError.ReadToEnd();
                if (!process.WaitForExit(10_000))
                {
                    try { process.Kill(true); } catch { }
                    return "";
                }
                code = process.ExitCode;
                return output;
            }
        }
        catch { return ""; }
    }
}
