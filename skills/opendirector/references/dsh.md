# OpenDirector in DeepSeek Harness

Use only the official npm package `dsh-opendirector`. Use the OpenDirector sidebar to select Desktop, a local service or a remote service. Never install a separate app, CLI, server,
connector or skill directory as part of DSH setup, even if a step fails.

## Use the selected DSH profile

For download only, run `npm pack dsh-opendirector@latest --registry=https://registry.npmjs.org/`
in the requested directory and stop before adding it.

Check the profile's plugins first. Reuse an enabled installation unless updating.
For a connection problem, go straight to verification. For an update, check
the installed and published versions and keep the same profile and settings.

- **DSH Desktop.** Open Plugins (插件) → Add plugin (添加插件), enter `dsh-opendirector`,
  and select Install (安装). For an existing plugin
  use its update control if available.
- **DSH CLI.** Check that pnpm is on PATH and compare DSH and Node.js versions
  with `npm view dsh-opendirector@latest engines --registry=https://registry.npmjs.org/`.
  Replace PROFILE with the selected profile name. Never reset an existing profile.
  For a new Web profile only,
  initialize it with `dsh --profile "PROFILE" --from-default-profile web --dump-config`
  and discard the output. To install or update, run

  ```sh
  dsh plugin --profile "PROFILE" add dsh-opendirector@latest --registry=https://registry.npmjs.org/
  ```

## Verify the plugin and connection separately

1. Confirm that the selected profile lists `dsh-opendirector`. Reload the profile and open **OpenDirector** in the sidebar.
2. Check the selected service and its project list. An empty workspace is valid. If disconnected, select the intended service in the sidebar.
3. Call `opendirector_connection` without arguments to discover the CLI and service URL. Use the returned executable and pass `--url` before the command. If the tool reports `cli_missing`, report the missing CLI separately from the connection status.
4. To find a project by name or ID, pass `projectQuery` without `prefix`. Search is read-only. Start a new chat after switching services.

Report which checks passed and what remains unverified. Keep configuration
dumps, credentials and project details out of the report.
