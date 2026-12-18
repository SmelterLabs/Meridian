' Meridian service launcher for Task Scheduler. Runs hidden and waits so the task's
' IgnoreNew setting covers the whole process lifetime, and starts the service again whenever it
' exits (see the loop at the end). Output goes to
' %LOCALAPPDATA%\com.smelterlabs.meridian\<service>.log (appended) so failures are not blind.
'   wscript run-service-hidden.vbs runtime   -> apps\runtime\target\release\meridian-runtime.exe
'   wscript run-service-hidden.vbs bridge    -> node apps\bridge\dist\index.js
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
repo = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
shell.CurrentDirectory = repo
service = WScript.Arguments(0)
logDir = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\com.smelterlabs.meridian"
If Not fso.FolderExists(logDir) Then fso.CreateFolder(logDir)
logFile = logDir & "\" & service & ".log"
' A process that outlived the last run can still hold the log. The redirect below would then
' fail and the service would never start, with nothing written anywhere. Log to a dated file.
On Error Resume Next
Set probe = fso.OpenTextFile(logFile, 8, True)
If Err.Number <> 0 Then
  stamp = Year(Now) & Right("0" & Month(Now), 2) & Right("0" & Day(Now), 2) & "-" & Right("0" & Hour(Now), 2) & Right("0" & Minute(Now), 2) & Right("0" & Second(Now), 2)
  logFile = logDir & "\" & service & "-" & stamp & ".log"
Else
  probe.Close
End If
On Error GoTo 0
If service = "runtime" Then
  exe = """" & repo & "\apps\runtime\target\release\meridian-runtime.exe"""
ElseIf service = "bridge" Then
  exe = """C:\Program Files\nodejs\node.exe"" """ & repo & "\apps\bridge\dist\index.js"""
Else
  WScript.Quit 2
End If
command = "cmd.exe /c """ & exe & " >> """ & logFile & """ 2>&1"""
' Keep the service up. A crash, or the system refusing it memory, ends the process without
' ending this launcher, and the scheduled task has only a logon trigger: without this loop the
' service stays down until someone restarts it by hand. Stopping the scheduled task ends this
' launcher and its child together, so restart-service.ps1 and the Runtime swap are unaffected.
' A service that exits within a minute of starting waits longer each time (5 s doubling to
' 5 min), so a start that cannot succeed (port taken, build missing) does not spin.
quickFailures = 0
Do
  started = Now
  exitCode = shell.Run(command, 0, True)
  If DateDiff("s", started, Now) < 60 Then
    quickFailures = quickFailures + 1
  Else
    quickFailures = 0
  End If
  delay = 5
  For i = 2 To quickFailures
    If delay < 300 Then delay = delay * 2
  Next
  If delay > 300 Then delay = 300
  On Error Resume Next
  Set note = fso.OpenTextFile(logFile, 8, True)
  If Err.Number = 0 Then
    note.WriteLine "[launcher] " & service & " exited with code " & exitCode & " at " & Now & "; starting it again in " & delay & " s"
    note.Close
  End If
  Err.Clear
  On Error GoTo 0
  WScript.Sleep delay * 1000
Loop
