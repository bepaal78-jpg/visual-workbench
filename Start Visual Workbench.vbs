Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
rootDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = rootDir
Set env = shell.Environment("PROCESS")
env.Remove("ELECTRON_RUN_AS_NODE")
env("NODE_ENV") = "production"
branded = rootDir & "\dist-app\Visual Workbench.exe"
If Not fso.FileExists(branded) Then branded = rootDir & "\dist-app\T3 Visual Workbench.exe"
If fso.FileExists(branded) Then
  cmd = """" & branded & """"
Else
  cmd = """" & rootDir & "\node_modules\electron\dist\electron.exe"" """ & rootDir & "\apps\desktop"""
End If
shell.Run cmd, 1, False
