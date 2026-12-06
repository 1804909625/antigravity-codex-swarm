// The harness runs in its own Node process. Remove repository, index, object,
// template and config overrides before it spawns *any* Git process (including
// the production runner/reclaimer). Do not edit the caller's Git config.
export function isolateGitEnvironment() {
  for (const name of Object.keys(process.env)) {
    if (/^GIT_/i.test(name)) delete process.env[name];
  }
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  process.env.GIT_TERMINAL_PROMPT = '0';
}
