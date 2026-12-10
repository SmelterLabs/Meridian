' Meridian service launcher for Task Scheduler. Runs hidden and waits so the task's
' IgnoreNew setting covers the whole process lifetime. Output goes to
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
WScript.Quit shell.Run(command, 0, True)
