// Tarjuman.exe: what the Start menu and desktop shortcuts of the installed app run.
//
// It starts the bundled Node with the launcher (app\dist\server\launcher.js) without any
// window, waits for it, and shows its message when it reports a problem. A small program of
// its own rather than a patched node.exe: the runtime keeps its publisher's signature.
//
// Compiled by scripts/package.mjs with the C# compiler that is part of Windows (.NET
// Framework 4), so it is written in C# 5.

using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

static class Program
{
    [STAThread]
    static int Main()
    {
        string folder = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(folder, "runtime", "node.exe");
        string launcher = Path.Combine(folder, "app", "dist", "server", "launcher.js");
        // A file rather than a pipe: the server the launcher starts would inherit a pipe and
        // keep it open for as long as it runs.
        string errorFile = Path.Combine(Path.GetTempPath(), "tarjuman-start-" + Guid.NewGuid().ToString("N") + ".txt");

        ProcessStartInfo start = new ProcessStartInfo(node, Quote(launcher) + " --error-file " + Quote(errorFile));
        start.UseShellExecute = false;
        start.CreateNoWindow = true;
        start.WorkingDirectory = folder;

        try
        {
            using (Process process = Process.Start(start))
            {
                process.WaitForExit();
                if (process.ExitCode == 0) return 0;
            }
            string message = File.Exists(errorFile) ? File.ReadAllText(errorFile).Trim() : "";
            Show(message.Length > 0 ? message : "Tarjuman could not start.");
            return 1;
        }
        catch (Exception error)
        {
            Show("Tarjuman could not start: " + error.Message);
            return 1;
        }
        finally
        {
            try { File.Delete(errorFile); } catch (IOException) { } catch (UnauthorizedAccessException) { }
        }
    }

    static string Quote(string path)
    {
        return "\"" + path + "\"";
    }

    static void Show(string message)
    {
        MessageBox.Show(message, "Tarjuman", MessageBoxButtons.OK, MessageBoxIcon.Error);
    }
}
