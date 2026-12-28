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

' A Bridge that wants to be restarted (a new build is ready) exits with this code, and the loop at
' the end starts it again at once. The Bridge only does that when it knows this launcher is running
' and understands the code: MERIDIAN_LAUNCHER_RESTART names a file this launcher keeps open for as
' long as it lives, which no other process can then open for writing. Without the variable, or once
' the launcher is gone, the Bridge restarts through restart-service.ps1 instead.
' The same value is in apps\bridge\src\launcher-restart.ts.
Const RESTART_EXIT_CODE = 75
Set processEnv = shell.Environment("PROCESS")
restartLog = logDir & "\bridge-restart.log"
If service = "bridge" Then
  lockFile = logDir & "\bridge-launcher.lock"
  On Error Resume Next
  Set launcherLock = fso.OpenTextFile(lockFile, 8, True)
  If Err.Number = 0 Then processEnv("MERIDIAN_LAUNCHER_RESTART") = lockFile
  Err.Clear
  On Error GoTo 0
End If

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

' A build puts the new Bridge in place with two renames: dist to dist.previous, then the folder it
' built to dist (scripts\staged-build.mjs). Stopped between the two, there is no dist to start
' from, and the build it held is whole in dist.previous: put it back. Looked at before every start.
Sub RestoreBridgeBuild()
  built = repo & "\apps\bridge\dist"
  replaced = repo & "\apps\bridge\dist.previous"
  If fso.FolderExists(built) Or Not fso.FolderExists(replaced) Then Exit Sub
  On Error Resume Next
  fso.MoveFolder replaced, built
  If Err.Number = 0 Then WriteLog "a build was stopped while it was being put in place; the build before it was put back"
  Err.Clear
  On Error GoTo 0
End Sub

' One line in the restart log, in the form restart-service.ps1 writes there.
Sub WriteRestartLog(text)
  stamp = Year(Now) & "-" & Right("0" & Month(Now), 2) & "-" & Right("0" & Day(Now), 2) & "T" & Right("0" & Hour(Now), 2) & ":" & Right("0" & Minute(Now), 2) & ":" & Right("0" & Second(Now), 2)
  On Error Resume Next
  Set note = fso.OpenTextFile(restartLog, 8, True)
  If Err.Number = 0 Then
    note.WriteLine "[" & stamp & "] " & text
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
' A Bridge that exits with RESTART_EXIT_CODE asked to be started again and is, with no wait. If the
' start exits within a minute without signalling readiness, the failure goes in the restart log,
' and the usual growing wait applies. MERIDIAN_RESTART_ATTEMPT tells the Bridge which start of a
' requested restart it is (0: none was requested), so the one that stays up can report the others.
' A Bridge that asks again within two seconds of starting is treated as any other exit, so a build
' that only ever asks cannot spin.
quickFailures = 0
restartAttempt = 0
Do
  started = Now
  readyFile = ""
  If service = "bridge" Then
    ' A fresh name per attempt keeps a previous ready signal from masking a failed start.
    If restartAttempt > 0 Then readyFile = fso.BuildPath(logDir, fso.GetTempName)
    processEnv("MERIDIAN_RESTART_READY") = readyFile
  End If
  If service = "bridge" Then RestoreBridgeBuild
  command = ServiceCommand()
  exitCode = -1
  If command = "" Then
    outcome = "Node.js (node.exe) was not found on PATH at " & Now & ", so the Bridge was not started"
  Else
    If service = "bridge" Then processEnv("MERIDIAN_RESTART_ATTEMPT") = CStr(restartAttempt)
    exitCode = shell.Run(command, 0, True)
    outcome = service & " exited with code " & exitCode & " at " & Now
  End If
  If readyFile <> "" Then
    If fso.FileExists(readyFile) Then
      restartAttempt = 0
      On Error Resume Next
      fso.DeleteFile readyFile
      Err.Clear
      On Error GoTo 0
    End If
  End If
  ranFor = DateDiff("s", started, Now)
  If service = "bridge" And exitCode = RESTART_EXIT_CODE And ranFor >= 2 Then
    quickFailures = 0
    restartAttempt = 1
    WriteLog outcome & ": restart requested; starting it again now"
  Else
    If ranFor < 60 Then
      quickFailures = quickFailures + 1
    Else
      quickFailures = 0
    End If
    delay = 5
    For i = 2 To quickFailures
      If delay < 300 Then delay = delay * 2
    Next
    If delay > 300 Then delay = 300
    If restartAttempt > 0 Then
      If ranFor < 60 Then
        If command = "" Then
          WriteRestartLog "Bridge restart failed: Node.js (node.exe) was not found on PATH (start " & restartAttempt & "). Looking again in " & delay & " s."
        Else
          WriteRestartLog "Bridge restart failed: the new build exited with code " & exitCode & " after " & ranFor & " s (start " & restartAttempt & "). Starting it again in " & delay & " s. Its output is in " & logFile & "."
        End If
        restartAttempt = restartAttempt + 1
      Else
        restartAttempt = 0
      End If
    End If
    If command = "" Then
      WriteLog outcome & "; looking again in " & delay & " s"
    Else
      WriteLog outcome & "; starting it again in " & delay & " s"
    End If
    WScript.Sleep delay * 1000
  End If
Loop
