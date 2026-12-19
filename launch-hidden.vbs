' Starts the LithoLab dev server with no visible window. The server exits on its own
' when the browser tab is closed (see autoShutdown in vite.config.ts).
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = dir
sh.Run "cmd /c npm run dev -- --open /LithoLab/ > """ & sh.ExpandEnvironmentStrings("%TEMP%") & "\lithoLab-server.log"" 2>&1", 0, False
