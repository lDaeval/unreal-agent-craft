# MCP client

`ue_mcp.mjs` is a dependency-free Node client (18 or newer) for the Unreal Editor MCP endpoint. It keeps one session,
never sends a write twice, reports clear errors, and survives editor restarts, which drop the session tools of an agent.

```bash
node mcp/ue_mcp.mjs list
node mcp/ue_mcp.mjs describe <toolset> [tool]
node mcp/ue_mcp.mjs call <toolset> <tool> '<json>' [--out file] [--max chars] [--timeout ms]
node mcp/ue_mcp.mjs script <file.py> [--out file]          # ProgrammaticToolset sandbox script
node mcp/ue_mcp.mjs py <file.py> [args...] [--out file] [--timeout ms]   # editor Python, import unreal works
```

Library use (`import { connect, call, callRaw, textOf, McpError, runEditorPython } from './ue_mcp.mjs'`): the first call
opens the shared session. The endpoint is `UE_MCP_URL`, else the `unreal-mcp` entry of the nearest `.mcp.json` above this
file or the working directory, else `http://127.0.0.1:8000/mcp`.

## Editor Python (`py`)

`py` types into the Output Log console box of the running editor (found with `SlateInspectorToolset.Snapshot`, the textbox
next to the "Cmd"/"Python" combo). It sends no mouse click and does not switch the mode: in "Cmd" mode it types
`py "<file>"`, in "Python" mode the path alone. The editor returns nothing, so the client runs the script through a
small wrapper that sets `BNW_PY_OUT` (the `--out` file, else a temporary one), captures `print` output and a traceback,
and writes a status file. The script writes its result to the path in `BNW_PY_OUT`; the client prints that file after
the printed output, and exits 1 on a traceback. Extra arguments become `sys.argv[1:]`. The Output Log must be open and the
editor must not be in PIE immersive mode.

Headless fallback (no editor window, no MCP; `import unreal` works, nothing is saved unless the script saves):

```bash
UnrealEditor-Win64-DebugGame-Cmd.exe <project>.uproject -run=pythonscript -script="<abs path>.py" -unattended -nopause -nosplash -nullrhi -abslog=<log>
```

Python errors show as `LogPython: Error:` in the log and the commandlet then exits 127. Code behind
`!IsRunningCommandlet()` does not run there; for that, start the editor with `-ExecutePythonScript="<abs>.py"` and no
`-run=`, and stop it when the script's result file appears.
