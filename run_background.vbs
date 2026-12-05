Set FSO = CreateObject("Scripting.FileSystemObject")
ScriptDir = FSO.GetParentFolderName(WScript.ScriptFullName)
ParentDir = FSO.GetParentFolderName(ScriptDir)
Set WshShell = CreateObject("WScript.Shell")

PythonExe = ParentDir & "\.venv\Scripts\pythonw.exe"
If Not FSO.FileExists(PythonExe) Then
    PythonExe = ParentDir & "\.venv\Scripts\python.exe"
End If
If Not FSO.FileExists(PythonExe) Then
    PythonExe = "pythonw.exe"
End If

ServerPy = ScriptDir & "\server.py"
WshShell.CurrentDirectory = ScriptDir
WshShell.Run chr(34) & PythonExe & chr(34) & " " & chr(34) & ServerPy & chr(34) & " --no-browser", 0, False
Set WshShell = Nothing
Set FSO = Nothing
