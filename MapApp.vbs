Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
exe = dir & "\node_modules\electron\dist\electron.exe"
If Not fso.FileExists(exe) Then
  MsgBox "Electron is not installed. Run the setup bat first.", 48, "Map Auto Builder"
  WScript.Quit 1
End If
sh.CurrentDirectory = dir
sh.Run """" & exe & """ .", 1, False
