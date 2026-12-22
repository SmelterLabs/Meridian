' Meridian service launcher, run by the scheduled tasks install-services.ps1 creates, or directly
' by restart-service.ps1 when there are none. Runs hidden and waits so a task's IgnoreNew setting
' covers the whole process lifetime, and starts the service again whenever it exits (see the loop
' at the end). Output goes to
' %LOCALAPPDATA%\com.smelterlabs.meridian\<service>.log (appended) so failures are not blind.
'   wscript run-service-hidden.vbs runtime          -> apps\runtime\target\release\meridian-runtime.exe
'   wscript run-service-hidden.vbs bridge [node]    -> node apps\bridge\dist\index.js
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
If service <> "runtime" And service <> "bridge" Then WScript.Quit 2
' An optional second argument names the node.exe to run the Bridge with.
preferredNode = ""
If WScript.Arguments.Count > 1 Then preferredNode = WScript.Arguments(1)

' The node.exe that runs the Bridge: the one named on the command line while it exists, then the
' first node.exe on PATH. Empty when there is none.
' Node is installed in different folders on different computers (the installer, a version
' manager, a package manager), so no folder is assumed.
Function FindNode()
  FindNode = ""
  If preferredNode <> "" Then
    If fso.FileExists(preferredNode) Then
      FindNode = preferredNode
      Exit Function
    End If
  End If
  For Each folder In Split(shell.ExpandEnvironmentStrings("%PATH%"), ";")
    folder = Trim(Replace(folder, """", ""))
    If folder <> "" Then
      If fso.FileExists(fso.BuildPath(folder, "node.exe")) Then
        FindNode = fso.BuildPath(folder, "node.exe")
        Exit Function
      End If
    End If
  Next
End Function

' The command that runs the service, or empty when the Bridge has no Node to run with.
Function ServiceCommand()
  ServiceCommand = ""
  If service = "runtime" Then
    exe = """" & repo & "\apps\runtime\target\release\meridian-runtime.exe"""
  Else
    node = FindNode()
    If node = "" Then Exit Function
    exe = """" & node & """ """ & repo & "\apps\bridge\dist\index.js"""
  End If
  ServiceCommand = "cmd.exe /c """ & exe & " >> """ & logFile & """ 2>&1"""
End Function

Sub WriteLog(text)
  On Error Resume Next
  Set note = fso.OpenTextFile(logFile, 8, True)
  If Err.Number = 0 Then
    note.WriteLine "[launcher] " & text
    note.Close
  End If
  Err.Clear
  On Error GoTo 0
End Sub

' Keep the service up. A crash, or the system refusing it memory, ends the process without
' ending this launcher, and the scheduled task has only a logon trigger: without this loop the
' service stays down until someone restarts it by hand. Stopping the scheduled task ends this
' launcher and its child together, so restart-service.ps1 and the Runtime swap are unaffected.
' A service that exits within a minute of starting waits longer each time (5 s doubling to
' 5 min), so a start that cannot succeed (port taken, build missing) does not spin.
' Node is looked for again before every start, so installing or moving it is picked up without
' restarting this launcher; while there is none the wait grows the same way.
quickFailures = 0
Do
  started = Now
  command = ServiceCommand()
  If command = "" Then
    outcome = "Node.js (node.exe) was not found on PATH at " & Now & ", so the Bridge was not started"
  Else
    exitCode = shell.Run(command, 0, True)
    outcome = service & " exited with code " & exitCode & " at " & Now
  End If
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
  If command = "" Then
    WriteLog outcome & "; looking again in " & delay & " s"
  Else
    WriteLog outcome & "; starting it again in " & delay & " s"
  End If
  WScript.Sleep delay * 1000
Loop
