using System;
using System.IO;

public static class BrisaStorageCommand
{
    public const string Flag = "--storage-run";

    public static int Run(string[] args)
    {
        if (args == null || args.Length != 4 || !String.Equals(args[0], Flag, StringComparison.OrdinalIgnoreCase)) return 1;
        string full;
        try { full = Path.GetFullPath(args[1]); } catch { return 1; }
        if (!Path.IsPathFullyQualified(args[1]) || !String.Equals(full, args[1], StringComparison.OrdinalIgnoreCase)) return 1;
        if (args[2] != "0" && args[2] != "1") return 1;
        bool allowConfig = args[2] == "1";
        string hash = args[3] == "-" ? null : args[3];
        if (allowConfig)
        {
            if (hash == null || hash.Length != 64) return 1;
            for (int index = 0; index < hash.Length; index++)
            {
                char value = hash[index];
                if (!((value >= '0' && value <= '9') || (value >= 'a' && value <= 'f') || (value >= 'A' && value <= 'F'))) return 1;
            }
        }
        else if (hash != null) return 1;
        try
        {
            BrisaStorageTransaction.Run(full, true, 0, 0, allowConfig, hash);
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
}
