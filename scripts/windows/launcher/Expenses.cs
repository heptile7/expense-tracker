// Expenses.exe: opens the Expenses app like a desktop app.
//
// Double-click: starts the app in the background if it isn't running yet (no console window),
// waits until it answers, then opens it in its own Edge window (no tabs or address bar).
// "Expenses.exe --stop" stops the background app. Keep Expenses.exe in the expense-tracker folder.
//
// Built by scripts\windows\build-launcher.ps1 with the C# compiler that ships with Windows
// (.NET Framework 4, C# 5), so it needs no downloads. It only starts the app with the project's
// own Python (.venv) and opens http://127.0.0.1:<port>; it changes nothing else on the computer.
//
// Options for checks: --no-window (don't open a window), --quiet (no message boxes; the exit code tells).

using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Expenses")]
[assembly: AssemblyProduct("Expenses")]
[assembly: AssemblyDescription("Opens the Expenses app")]
[assembly: AssemblyVersion("1.0.0.0")]

static class Program
{
    static int Port = 8765;
    static bool Quiet;

    [STAThread]
    static int Main(string[] args)
    {
        string envPort = Environment.GetEnvironmentVariable("EXPENSE_TRACKER_PORT");
        int p;
        if (!string.IsNullOrEmpty(envPort) && int.TryParse(envPort, out p)) Port = p;
        Quiet = HasArg(args, "--quiet");
        bool stop = HasArg(args, "--stop");
        bool noWindow = HasArg(args, "--no-window");

        string root = FindRoot();
        if (root == null)
            return Fail(2, "Can't find the app next to Expenses.exe.\n\nKeep Expenses.exe in the expense-tracker folder, next to app.py.");
        if (stop)
            return Stop();

        bool first;
        using (var mutex = new Mutex(true, "Local\\ExpensesLauncher" + Port, out first))
        {
            if (!first) mutex.WaitOne(TimeSpan.FromSeconds(90));  // another click is already starting it
            if (!IsOurApp())
            {
                if (PortInUse())
                    return Fail(3, "Something else is using port " + Port + ", so Expenses can't start.");
                string pythonw = Path.Combine(root, @".venv\Scripts\pythonw.exe");
                if (!File.Exists(pythonw))
                    return Fail(4, "The app's Python environment (.venv) is missing.\n\nSet it up once: see README, Quick start.");
                var psi = new ProcessStartInfo(pythonw, "app.py");
                psi.WorkingDirectory = root;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                Process.Start(psi);
                if (!WaitForApp(TimeSpan.FromSeconds(60)))
                    return Fail(5, "Expenses didn't start within a minute.\n\nDetails are in " + Path.Combine(root, @"data\logs\app.log"));
            }
            try { mutex.ReleaseMutex(); } catch (ApplicationException) { }
        }
        if (!noWindow) OpenWindow();
        return 0;
    }

    static bool HasArg(string[] args, string name)
    {
        foreach (string a in args) if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    // The folder with app.py: where Expenses.exe is, or the folder above it.
    static string FindRoot()
    {
        string dir = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location);
        for (int i = 0; i < 2 && dir != null; i++)
        {
            if (File.Exists(Path.Combine(dir, "app.py"))) return dir;
            dir = Path.GetDirectoryName(dir);
        }
        return null;
    }

    static string Url { get { return "http://127.0.0.1:" + Port + "/"; } }

    // Our app answers /manifest.webmanifest with its name; anything else on the port isn't us.
    static bool IsOurApp()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(Url + "manifest.webmanifest");
            req.Timeout = 2000;
            req.Proxy = null;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var reader = new StreamReader(resp.GetResponseStream()))
                return reader.ReadToEnd().Contains("\"Expenses\"");
        }
        catch (Exception) { return false; }
    }

    static bool PortInUse()
    {
        try
        {
            using (var client = new TcpClient())
            {
                IAsyncResult r = client.BeginConnect("127.0.0.1", Port, null, null);
                bool ok = r.AsyncWaitHandle.WaitOne(500) && client.Connected;
                return ok;
            }
        }
        catch (Exception) { return false; }
    }

    static bool WaitForApp(TimeSpan limit)
    {
        DateTime until = DateTime.UtcNow + limit;
        while (DateTime.UtcNow < until)
        {
            if (IsOurApp()) return true;
            Thread.Sleep(500);
        }
        return false;
    }

    static void OpenWindow()
    {
        string[] edges = {
            Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles(x86)") ?? "", @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(Environment.GetEnvironmentVariable("ProgramFiles") ?? "", @"Microsoft\Edge\Application\msedge.exe"),
        };
        foreach (string edge in edges)
        {
            if (!File.Exists(edge)) continue;
            try
            {
                var psi = new ProcessStartInfo(edge, "--app=" + Url);
                psi.UseShellExecute = false;
                Process.Start(psi);
                return;
            }
            catch (Exception) { }
        }
        try { Process.Start(new ProcessStartInfo(Url) { UseShellExecute = true }); }  // the default browser
        catch (Exception e) { Fail(6, "Couldn't open a browser: " + e.Message + "\n\nOpen " + Url + " yourself."); }
    }

    // --stop: end the background app (the Python process listening on the port), nothing else.
    static int Stop()
    {
        int pid = ListeningPid();
        if (pid <= 0) { Info("Expenses isn't running."); return 0; }
        try
        {
            Process proc = Process.GetProcessById(pid);
            string name = proc.ProcessName.ToLowerInvariant();
            if (name != "python" && name != "pythonw")
                return Fail(7, "Port " + Port + " belongs to " + proc.ProcessName + ", not Expenses. Nothing was stopped.");
            proc.Kill();
            proc.WaitForExit(10000);
            Info("Expenses has stopped. Open it again with Expenses.exe.");
            return 0;
        }
        catch (Exception e) { return Fail(8, "Couldn't stop Expenses: " + e.Message); }
    }

    static int ListeningPid()
    {
        try
        {
            var psi = new ProcessStartInfo("netstat", "-ano -p TCP");
            psi.UseShellExecute = false;
            psi.RedirectStandardOutput = true;
            psi.CreateNoWindow = true;
            using (Process netstat = Process.Start(psi))
            {
                string output = netstat.StandardOutput.ReadToEnd();
                netstat.WaitForExit(10000);
                foreach (string line in output.Split('\n'))
                {
                    string[] cols = line.Split(new[] { ' ', '\t', '\r' }, StringSplitOptions.RemoveEmptyEntries);
                    if (cols.Length >= 5 && cols[1] == "127.0.0.1:" + Port && cols[3] == "LISTENING")
                    {
                        int pid;
                        if (int.TryParse(cols[4], out pid)) return pid;
                    }
                }
            }
        }
        catch (Exception) { }
        return 0;
    }

    static int Fail(int code, string message)
    {
        if (!Quiet) MessageBox.Show(message, "Expenses", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        return code;
    }

    static void Info(string message)
    {
        if (!Quiet) MessageBox.Show(message, "Expenses", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }
}
